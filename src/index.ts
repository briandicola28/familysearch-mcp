import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { spawn } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { readFileSync, rmSync, statSync } from 'fs';
import { configPath, loadConfig, saveConfig, type FamilySearchConfig } from './config.js';
import {
  extractCookieValue,
  FamilySearchSessionClient,
  FamilySearchSessionError,
  formatCardBirthDeath,
  formatMarriage,
  formatMergeAnalysis,
  formatPersonSources,
  formatPersonSummary,
  type MergeAnalysisFilter,
  type RecordSearchParams,
} from './session-client.js';
import { formatIndexedRecord, recordMatches } from './image-tools.js';

// Tree person IDs (GJZ7-7SH) and record persona IDs (QK1V-3Q9N). The client
// re-checks this before building any URL path.
const familySearchId = (label: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9]{1,8}(?:-[A-Za-z0-9]{1,8}){0,4}$/, `Expected a FamilySearch ${label} such as GJZ7-7SH`)
    .describe(label);

const __dirname = dirname(fileURLToPath(import.meta.url));
const loginScriptPath = join(__dirname, '..', 'scripts', 'browser-login.mjs');
const downloadDocumentScriptPath = join(__dirname, '..', 'scripts', 'download-document.mjs');
const listFilmImagesScriptPath = join(__dirname, '..', 'scripts', 'list-film-images.mjs');
// Inline payloads above ~5 MB of base64 are rejected by most MCP clients.
const MAX_INLINE_BASE64 = 5 * 1024 * 1024;

let config: FamilySearchConfig = loadConfig();
const sessionClient = new FamilySearchSessionClient({
  sessionId: config.sessionId,
  fsAnid: config.fsAnid,
  cookies: config.cookies,
});

const persistConfig = () => {
  saveConfig(config);
  configMtimeMs = configFileMtimeMs();
};

const server = new McpServer({
  name: 'familysearch',
  version: '2.3.0',
});

const TOOL_PROFILE = (process.env.FAMILYSEARCH_TOOL_PROFILE || 'all').trim().toLowerCase();
const DISABLED_TOOLS = new Set(
  (process.env.FAMILYSEARCH_DISABLE_TOOLS || '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean),
);
const RECORDS_ONLY_TOOLS = new Set([
  'get-current-user',
  'search-records',
  'search-full-text',
  'get-record',
  'browse-waypoints',
  'get-image-index',
  'list-film-images',
  'search-catalog',
  'download-document',
]);
const DEFAULT_INLINE_IMAGES = !['0', 'false', 'no'].includes(
  (process.env.FAMILYSEARCH_INLINE_IMAGES || 'true').trim().toLowerCase(),
);

function isToolEnabled(name: string): boolean {
  if (DISABLED_TOOLS.has(name)) return false;
  if (TOOL_PROFILE === 'records-only') return RECORDS_ONLY_TOOLS.has(name);
  return true;
}

const registerTool: typeof server.tool = ((name: string, ...rest: unknown[]) => {
  if (!isToolEnabled(name)) return undefined;
  return (server.tool as (...args: unknown[]) => unknown)(name, ...rest);
}) as typeof server.tool;

// npm run login writes the session from a separate process, so pick up a
// newer config file instead of requiring the MCP client to be restarted.
let configMtimeMs = configFileMtimeMs();

function configFileMtimeMs(): number {
  try {
    return statSync(configPath).mtimeMs;
  } catch {
    return 0;
  }
}

function reloadConfigIfChanged(): void {
  const mtime = configFileMtimeMs();
  if (mtime && mtime !== configMtimeMs) {
    configMtimeMs = mtime;
    config = loadConfig();
    sessionClient.setSession(config.sessionId, config.fsAnid, config.cookies);
  }
}

function isAuthenticated(): boolean {
  reloadConfigIfChanged();
  return sessionClient.isAuthenticated();
}

function authRequiredText(): string {
  return 'Not authenticated. Run login-with-browser or set-session-cookie first.';
}

function formatError(error: unknown): string {
  if (error instanceof FamilySearchSessionError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return JSON.stringify(error);
}

function formatNote(note: unknown): string | null {
  if (typeof note === 'string') return note;
  if (note && typeof note === 'object') {
    const record = note as Record<string, unknown>;
    const text = record.text ?? record.content ?? record.value;
    if (typeof text === 'string') return text;
  }
  return null;
}

function transcriptExcerpt(text: string, highlights: string[], maxLength = 700): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;

  const lower = normalized.toLocaleLowerCase();
  const matchIndex = highlights
    .map((highlight) => lower.indexOf(highlight.toLocaleLowerCase()))
    .find((index) => index >= 0) ?? 0;
  const start = Math.max(0, matchIndex - Math.floor(maxLength / 3));
  const end = Math.min(normalized.length, start + maxLength);
  return `${start > 0 ? '…' : ''}${normalized.slice(start, end)}${end < normalized.length ? '…' : ''}`;
}

function applySessionCookies(cookies: string, sessionId?: string, fsAnid?: string): void {
  config.cookies = cookies.trim();
  config.sessionId = sessionId?.trim() || extractCookieValue(config.cookies, 'fssessionid');
  config.fsAnid = fsAnid?.trim() || extractCookieValue(config.cookies, 'fs_anid');
  sessionClient.setSession(config.sessionId, config.fsAnid, config.cookies);
}

interface DocumentDownloadResult {
  imageId: string;
  format: string;
  outputPath: string;
  bytes: number;
  viewerUrl: string;
  highResolution: boolean;
  alreadyDownloaded?: boolean;
}

interface FilmImagesResult {
  dgs: string;
  total: number;
  startImage: number;
  filmUrl: string;
  entries: Array<{ imageNumber: number; imageId: string; arkUrl: string; thumbnailUrl: string }>;
}

function runJsonHelper<T>(scriptPath: string, options: Record<string, unknown>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, JSON.stringify(options)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(stderr.trim() || `${label} exited with code ${code}`));
      try { resolve(JSON.parse(stdout) as T); }
      catch { reject(new Error(`${label} returned invalid output: ${stdout.slice(0, 200)}`)); }
    });
  });
}

async function downloadDocument(options: Record<string, unknown>): Promise<DocumentDownloadResult> {
  return runJsonHelper<DocumentDownloadResult>(downloadDocumentScriptPath, options, 'Document download');
}

registerTool(
  'set-session-cookie',
  'Authenticate using browser cookies copied from familysearch.org (DevTools console: copy(document.cookie)). Prefer login-with-browser: cookies passed here travel through the AI conversation, while login-with-browser keeps them on this machine.',
  {
    cookies: z
      .string()
      .optional()
      .describe('Full cookie string from document.cookie (recommended)'),
    sessionId: z
      .string()
      .optional()
      .describe('The fssessionid cookie alone (may be blocked without bot-protection cookies)'),
    fsAnid: z.string().optional().describe('Optional fs_anid cookie value'),
  },
  async ({ cookies, sessionId, fsAnid }: { cookies?: string; sessionId?: string; fsAnid?: string }) => {
    if (!cookies && !sessionId) {
      return {
        content: [{ type: 'text', text: 'Provide either cookies (full string, recommended) or sessionId.' }],
      };
    }

    applySessionCookies(cookies || '', sessionId, fsAnid);

    try {
      const user = await sessionClient.validateSession({
        displayName: config.userDisplayName,
        personId: config.userPersonId,
      });
      config.userDisplayName = user.displayName;
      config.userPersonId = user.personId;
      persistConfig();

      return {
        content: [
          {
            type: 'text',
            text: `Browser session saved. Authenticated as ${user.displayName}${user.personId ? ` (${user.personId})` : ''}.`,
          },
        ],
      };
    } catch (error) {
      config.cookies = '';
      config.sessionId = '';
      config.fsAnid = '';
      sessionClient.setSession('', '', '');
      persistConfig();
      return {
        content: [{ type: 'text', text: `Session validation failed: ${formatError(error)}` }],
      };
    }
  },
);

registerTool(
  'login-with-browser',
  'Open a browser window to log in to FamilySearch and save the session cookie locally',
  {},
  async () => {
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [loginScriptPath], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });

        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(stderr || `Browser login exited with code ${code}`));
        });
      });
    } catch (error) {
      return {
        content: [{ type: 'text', text: `Browser login failed: ${formatError(error)}` }],
      };
    }

    config = loadConfig();
    sessionClient.setSession(config.sessionId, config.fsAnid, config.cookies);

    if (!isAuthenticated()) {
      return {
        content: [{ type: 'text', text: 'Browser login did not save a session cookie.' }],
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: 'Browser login complete. Session saved to ~/.familysearch-mcp/config.json.',
        },
      ],
    };
  },
);

registerTool('get-current-user', 'Verify that the FamilySearch session is active and return the signed-in account info', {}, async () => {
  if (!isAuthenticated()) {
    return { content: [{ type: 'text', text: authRequiredText() }] };
  }

  try {
    const user = await sessionClient.validateSession({
      displayName: config.userDisplayName,
      personId: config.userPersonId,
    });
    config.userDisplayName = user.displayName;
    config.userPersonId = user.personId;
    persistConfig();

    return {
      content: [
        {
          type: 'text',
          text: `Current user: ${user.displayName}\nPerson ID: ${user.personId || 'Unknown'}`,
        },
      ],
    };
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Error fetching user info: ${formatError(error)}` }],
    };
  }
});

registerTool(
  'search-persons',
  'Search for person records in FamilySearch',
  {
    name: z.string().optional().describe('Full name (split into given name + surname when givenName/surname are omitted)'),
    givenName: z.string().optional().describe('Given name(s); preferred over "name" for exact control'),
    surname: z.string().optional().describe('Surname/last name; preferred over "name" for exact control'),
    birthDate: z.string().optional().describe('Birth date (YYYY-MM-DD)'),
    birthPlace: z.string().optional().describe('Birth place'),
    deathDate: z.string().optional().describe('Death date (YYYY-MM-DD)'),
    deathPlace: z.string().optional().describe('Death place'),
    gender: z.enum(['MALE', 'FEMALE']).optional().describe('Gender'),
    limit: z.number().int().min(1).max(100).optional().describe('Maximum number of results (default: 10, max: 100)'),
    offset: z.number().int().min(0).optional().describe('Result offset for pagination (default: 0)'),
  },
  async (params) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const persons = await sessionClient.searchPersons(params);
      if (!persons.length) {
        return { content: [{ type: 'text', text: 'No persons found matching your search criteria.' }] };
      }

      const resultsText = persons
        .map(
          (person, index) =>
            `${index + 1}. ${person.name} (${person.id})\n   Gender: ${person.gender}\n   Birth: ${person.birth}\n   Death: ${person.death}`,
        )
        .join('\n\n');

      return {
        content: [{ type: 'text', text: `Found ${persons.length} matching records:\n\n${resultsText}` }],
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error searching persons: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'get-person',
  'Read one person from the community-edited FamilySearch shared tree (names, vital facts, parents, spouses, notes). Treat tree data as a research hint, not primary evidence; follow get-person-sources or search-records to verify against original documents.',
  {
    personId: familySearchId('Person ID'),
  },
  async ({ personId }: { personId: string }) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const { card, notes, family } = await sessionClient.getPersonDetails(personId);
      const gender = card.gender || card.genderConclusion?.details?.gender || 'Unknown';
      const { birth, death } = formatCardBirthDeath(card);

      const lines = [
        'Person Details:',
        `ID: ${personId}`,
        `Name: ${card.name || 'Unknown'}`,
        `Gender: ${gender}`,
        `Lifespan: ${card.lifespan || 'Unknown'}`,
        `Birth: ${birth}`,
        `Death: ${death}`,
      ];

      const parents = new Set<string>();
      for (const group of family.parents || []) {
        if (group.parent1) parents.add(formatPersonSummary(group.parent1));
        if (group.parent2) parents.add(formatPersonSummary(group.parent2));
      }
      if (parents.size) {
        lines.push('', `Parents:\n${[...parents].map((p) => `  - ${p}`).join('\n')}`);
      }

      const spouseLines: string[] = [];
      for (const group of family.spouses || []) {
        const spouse = group.parent1?.id === personId ? group.parent2 : group.parent1;
        if (spouse) {
          spouseLines.push(`  - ${formatPersonSummary(spouse)}${formatMarriage(group)}`);
          for (const { child } of group.children || []) {
            if (child) spouseLines.push(`      child: ${formatPersonSummary(child)}`);
          }
        }
      }
      if (spouseLines.length) {
        lines.push('', `Spouses & children:\n${spouseLines.join('\n')}`);
      }

      const noteTexts = notes.map(formatNote).filter((note): note is string => Boolean(note));
      if (noteTexts.length) {
        lines.push('', `Notes:\n${noteTexts.map((note) => `  - ${note}`).join('\n')}`);
      }

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error fetching person details: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'get-ancestors',
  'Get ancestors of a specific person',
  {
    personId: familySearchId('Person ID'),
    generations: z.number().int().min(1).max(8).optional().describe('Number of generations (default: 4, max: 8)'),
  },
  async ({ personId, generations = 4 }: { personId: string; generations?: number }) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const lines = await sessionClient.getAncestors(personId, generations);
      return {
        content: [
          {
            type: 'text',
            text: `Ancestors (${Math.min(generations || 4, 8)} generations):\n\n${lines.join('\n')}`,
          },
        ],
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error fetching ancestors: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'get-descendants',
  'Get descendants of a specific person',
  {
    personId: familySearchId('Person ID'),
    generations: z.number().int().min(1).max(3).optional().describe('Number of generations (default: 2, max: 3)'),
  },
  async ({ personId, generations = 2 }: { personId: string; generations?: number }) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const lines = await sessionClient.getDescendants(personId, generations);
      return {
        content: [
          {
            type: 'text',
            text: `Descendants (${Math.min(generations || 2, 3)} generations):\n\n${lines.join('\n')}`,
          },
        ],
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error fetching descendants: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'get-family',
  'Get parents, siblings, spouses (with marriage date and place) and children of a person in the Family Tree',
  {
    personId: familySearchId('Person ID'),
  },
  async ({ personId }: { personId: string }) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const lines = await sessionClient.getFamily(personId);
      return { content: [{ type: 'text', text: `Family of ${personId}:\n\n${lines.join('\n')}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error fetching family: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'get-research-suggestions',
  "List ancestors (and the root person's children) that have pending record hints (RECORD_HINTS) or FamilySearch research suggestions such as NO_SOURCES_ATTACHED, MISSING_VITAL_EVENT_YEAR or POSSIBLE_CHILD_GAP_AT_END",
  {
    personId: familySearchId('Root person ID'),
    generations: z.number().int().min(1).max(8).optional().describe('Number of ancestor generations (default: 4, max: 8)'),
  },
  async ({ personId, generations = 4 }: { personId: string; generations?: number }) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const lines = await sessionClient.getResearchSuggestions(personId, generations);
      const text = lines.length ? lines.join('\n') : 'No record hints or research suggestions found.';
      return { content: [{ type: 'text', text: `Research suggestions around ${personId}:\n\n${text}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error fetching research suggestions: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'get-person-sources',
  'List the sources attached to a Family Tree person (the "Sources" tab): title, link to the original record or archive, citation, notes and when it was attached. Read-only.',
  {
    personId: familySearchId('Person ID'),
  },
  async ({ personId }: { personId: string }) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const sources = await sessionClient.getPersonSources(personId);
      return { content: [{ type: 'text', text: `Sources of ${personId}:\n${formatPersonSources(sources).join('\n')}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error fetching sources: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'analyze-merge',
  'Dry-run analysis of merging two Family Tree persons: shows both people, what would be copied from the duplicate, which resources conflict, and any FamilySearch warning (e.g. "must switch order"). Read-only: it never performs the merge. Merging itself must be done on familysearch.org.',
  {
    survivorId: familySearchId('Survivor person ID (the one that is kept)'),
    duplicateId: familySearchId('Duplicate person ID (the one that is merged into the survivor)'),
    filter: z
      .enum([
        'CoupleRelationships',
        'NonVitalConclusions',
        'ParentChildRelationshipsAsChild',
        'ParentChildRelationshipsAsParent',
        'SourceReferences',
        'VitalConclusions',
      ])
      .optional()
      .describe('Only analyse one category of data'),
  },
  async ({
    survivorId,
    duplicateId,
    filter,
  }: {
    survivorId: string;
    duplicateId: string;
    filter?: MergeAnalysisFilter;
  }) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const result = await sessionClient.analyzeMerge(survivorId, duplicateId, filter);
      return { content: [{ type: 'text', text: formatMergeAnalysis(result, filter).join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error analysing merge: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'find-duplicates',
  'Look for likely duplicate persons around a person, using the family structure: parents that look alike when a person is linked to several parent sets, and children of the same couple born the same year (confirmed or ruled out by exact birth date and place). Read-only; results are suspects to verify with analyze-merge, not conclusions.',
  {
    personId: familySearchId('Person ID whose parents, siblings and children are checked'),
  },
  async ({ personId }: { personId: string }) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const { findings, unchecked } = await sessionClient.findDuplicates(personId);
      if (!findings.length && !unchecked) {
        return { content: [{ type: 'text', text: `No duplicate suspects found around ${personId}.` }] };
      }
      const lines = findings.map(
        (finding) => `- [${finding.strength}] ${finding.summary} (analyze-merge: ${finding.ids[0]} / ${finding.ids[1]})`,
      );
      if (unchecked) lines.push(`- ${unchecked} more same-year pair(s) not checked to protect the rate limit; run again on a child or sibling.`);
      return { content: [{ type: 'text', text: `Duplicate suspects around ${personId}:\n\n${lines.join('\n')}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error looking for duplicates: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'get-record',
  'Read one indexed historical record in full by persona ID (from search-records): collection, citation, image ARK, every named person, extra fields (age, occupation, residence), and relationships. Call once per recordId (results are cached). This is still the index, not the original scan—pass the returned Image ARK to download-document to save the scan.',
  {
    recordId: familySearchId('Record persona ID'),
  },
  async ({ recordId }: { recordId: string }) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const { lines, cached } = await sessionClient.getRecordCached(recordId);
      const text = cached
        ? `${lines.join('\n')}\n\n[Cached: already fetched in this session — do not re-fetch ${recordId}; proceed to download-document or write your output.]`
        : lines.join('\n');
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error fetching record: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'search-records',
  'Search indexed historical records in FamilySearch. Each hit shows its facts with places, the collection, the related persons on the record (spouse, parents, children) and the record link. Years are YYYY; use the *From/*To fields for ranges. Searching by father, mother or spouse names is often the fastest way to confirm a family. Year filters drop records indexed without a date, so retry without them before concluding a record is absent. filmNumber searches inside one film (set of register books).',
  {
    givenName: z.string().optional().describe('Given name'),
    surname: z.string().optional().describe('Surname/last name'),
    exactSurname: z.boolean().optional().describe('Match the surname exactly (no spelling variants)'),
    gender: z.enum(['MALE', 'FEMALE']).optional().describe('Gender'),
    birthDate: z.string().optional().describe('Birth date/year as an open-ended lower bound (legacy; prefer birthYearFrom)'),
    birthYearFrom: z.string().optional().describe('Birth year range start'),
    birthYearTo: z.string().optional().describe('Birth year range end'),
    birthPlace: z.string().optional().describe('Birth place'),
    deathDate: z.string().optional().describe('Death date/year as an open-ended lower bound (legacy; prefer deathYearFrom)'),
    deathYearFrom: z.string().optional().describe('Death year range start'),
    deathYearTo: z.string().optional().describe('Death year range end'),
    deathPlace: z.string().optional().describe('Death place'),
    marriageYearFrom: z.string().optional().describe('Marriage year range start'),
    marriageYearTo: z.string().optional().describe('Marriage year range end'),
    marriagePlace: z.string().optional().describe('Marriage place'),
    residencePlace: z.string().optional().describe('Residence place'),
    anyPlace: z.string().optional().describe('Any place in the record'),
    spouseGivenName: z.string().optional().describe("Spouse's given name"),
    spouseSurname: z.string().optional().describe("Spouse's surname"),
    fatherGivenName: z.string().optional().describe("Father's given name"),
    fatherSurname: z.string().optional().describe("Father's surname"),
    motherGivenName: z.string().optional().describe("Mother's given name"),
    motherSurname: z.string().optional().describe("Mother's surname"),
    recordCountry: z.string().optional().describe('Restrict to records from this country, e.g. Brazil or Italy'),
    collectionId: z.string().optional().describe('Specific collection ID to search in'),
    filmNumber: z.string().regex(/^\d{1,9}$/).optional().describe('Only records indexed from this film / image group (DGS number, e.g. 4366075): searches inside one set of register books. Leave out year filters when using it: entries indexed without a date are dropped by them'),
    limit: z.number().int().min(1).max(100).optional().describe('Maximum number of results (default: 10, max: 100)'),
    offset: z.number().int().min(0).optional().describe('Result offset for pagination (default: 0)'),
  },
  async (params: RecordSearchParams) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }

    try {
      const { total, records } = await sessionClient.searchRecords(params);
      if (!records.length) {
        return { content: [{ type: 'text', text: 'No records found matching your search criteria.' }] };
      }

      const resultsText = records
        .map((record, index) =>
          [
            `${(params.offset || 0) + index + 1}. ${record.name} (${record.id}) — ${record.gender}`,
            `   Collection: ${record.collection}`,
            record.facts ? `   ${record.facts}` : '',
            record.relatives.length ? `   ${record.relatives.join('; ')}` : '',
            record.ark ? `   Record: ${record.ark}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        )
        .join('\n\n');

      return {
        content: [{ type: 'text', text: `Showing ${records.length} of ${total} records:\n\n${resultsText}` }],
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error searching records: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'search-full-text',
  'Search FamilySearch AI-generated full-text transcripts of unindexed document images',
  {
    keywords: z.string().optional().describe('Words or phrases anywhere in the OCR transcript; supports FamilySearch search syntax'),
    fullName: z.string().optional().describe('Person name to find in the document'),
    place: z.string().optional().describe('Place mentioned in or associated with the document'),
    yearFrom: z.number().int().min(1).max(3000).optional().describe('Earliest year'),
    yearTo: z.number().int().min(1).max(3000).optional().describe('Latest year'),
    imageGroupNumber: z.string().optional().describe('FamilySearch DGS/image group number'),
    collectionId: z.string().optional().describe('Restrict the search to a Full-Text collection ID'),
    limit: z.number().int().min(1).max(20).optional().describe('Maximum results (default: 5, max: 20)'),
    offset: z.number().int().min(0).optional().describe('Result offset for pagination (default: 0)'),
    includeFullTranscript: z.boolean().optional().describe('Return complete OCR text instead of an excerpt; use with a low limit'),
    matchMode: z.enum(['any', 'all', 'exact']).optional().describe('How multi-word keywords and names are matched: any (OR, default), all (AND), or exact phrase'),
  },
  async (params) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }
    if (!params.keywords && !params.fullName && !params.place && !params.imageGroupNumber && !params.collectionId) {
      return { content: [{ type: 'text', text: 'Provide at least one search term, place, DGS number, or collection ID.' }] };
    }
    if (params.yearFrom && params.yearTo && params.yearFrom > params.yearTo) {
      return { content: [{ type: 'text', text: 'yearFrom must be less than or equal to yearTo.' }] };
    }

    try {
      const results = await sessionClient.searchFullText(params);
      if (!results.entries.length) {
        return { content: [{ type: 'text', text: 'No full-text records found matching your search criteria.' }] };
      }

      const resultText = results.entries.map((entry, index) => {
        const transcript = params.includeFullTranscript
          ? entry.transcript
          : transcriptExcerpt(entry.transcript, entry.highlights);
        return [
          `${results.offset + index + 1}. ${entry.title}`,
          `   Image ID: ${entry.id}`,
          `   Collection: ${entry.collectionTitle || 'Unknown'}${entry.collectionId ? ` (${entry.collectionId})` : ''}`,
          `   Date: ${entry.recordDate}`,
          `   Place: ${entry.recordPlace}`,
          `   Type: ${entry.recordType}`,
          `   Scan: ${entry.sourceUrl || 'Unavailable'}`,
          `   OCR: ${transcript || 'No transcript returned'}`,
        ].join('\n');
      }).join('\n\n');

      return {
        content: [{
          type: 'text',
          text: `Found ${results.total} full-text records; showing ${results.entries.length} from offset ${results.offset}:\n\n${resultText}`,
        }],
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error searching full-text records: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'search-catalog',
  'Search the FamilySearch catalog for collections, films, image groups, books, and other holdings',
  {
    place: z.string().optional().describe('Place name'),
    keywords: z.string().optional().describe('Keywords across catalog metadata'),
    title: z.string().optional().describe('Words from the title'),
    author: z.string().optional().describe('Author or organization'),
    subject: z.string().optional().describe('Subject'),
    surname: z.string().optional().describe('Surname'),
    callNumber: z.string().optional().describe('Library call number'),
    filmNumber: z.string().optional().describe('Film, fiche, or DGS number; leading zeroes are accepted'),
    onlineOnly: z.boolean().optional().describe('Only return online material'),
    limit: z.number().int().min(1).max(50).optional().describe('Maximum results (default: 10)'),
    offset: z.number().int().min(0).optional().describe('Result offset (default: 0)'),
  },
  async (params) => {
    if (!isAuthenticated()) return { content: [{ type: 'text', text: authRequiredText() }] };
    if (!Object.entries(params).some(([key, value]) => !['limit', 'offset', 'onlineOnly'].includes(key) && value)) {
      return { content: [{ type: 'text', text: 'Provide at least one catalog search field.' }] };
    }
    try {
      const results = await sessionClient.searchCatalog(params);
      if (!results.entries.length) return { content: [{ type: 'text', text: 'No matching catalog items found.' }] };
      const text = results.entries.map((entry, index) => [
        `${results.offset + index + 1}. ${entry.title}`,
        `   Catalog: ${entry.url || entry.identifier || 'Unknown'}`,
        entry.creators.length ? `   Author: ${entry.creators.join('; ')}` : '',
        entry.coverage.length ? `   Coverage: ${entry.coverage.join('; ')}` : '',
        entry.subjects.length ? `   Subjects: ${entry.subjects.join('; ')}` : '',
        entry.holdings.length ? `   Holdings: ${entry.holdings.join('; ')}` : '',
      ].filter(Boolean).join('\n')).join('\n\n');
      return { content: [{ type: 'text', text: `Found ${results.total} catalog items; showing ${results.entries.length}:\n\n${text}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error searching the catalog: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'list-film-images',
  'List addressable images in a FamilySearch film/image group (DGS), starting at a chosen image number',
  {
    dgs: z.string().regex(/^\d{1,9}$/).describe('FamilySearch DGS/image group number; leading zeroes are optional'),
    startImage: z.number().int().min(1).optional().describe('First image number (default: 1)'),
    limit: z.number().int().min(1).max(100).optional().describe('Number of images to list (default: 20, max: 100)'),
  },
  async (params: { dgs: string; startImage?: number; limit?: number }) => {
    if (!isAuthenticated()) return { content: [{ type: 'text', text: authRequiredText() }] };
    try {
      const result = await runJsonHelper<FilmImagesResult>(listFilmImagesScriptPath, params, 'Film image listing');
      if (!result.entries.length) return { content: [{ type: 'text', text: `DGS ${result.dgs} has ${result.total} images, but none fall in the requested range.` }] };
      const text = result.entries.map((entry) => [
        `${entry.imageNumber}. ${entry.imageId}`,
        `   Viewer: ${entry.arkUrl}`,
        `   Thumbnail: ${entry.thumbnailUrl}`,
      ].join('\n')).join('\n\n');
      return { content: [{ type: 'text', text: `DGS ${result.dgs} contains ${result.total} images; showing ${result.entries.length} from image ${result.startImage}:\nFilm: ${result.filmUrl}\n\n${text}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error listing film images: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'browse-waypoints',
  "Browse a collection's image folders (waypoints) the way the image viewer does: place > town > register book. Shows the folder path, its sub-folders, how many images it holds, and optionally the image IDs for a range. Start from a collection ID (e.g. 1582573), then pass a sub-folder URL; the wc= value of any image URL also works. Use the image IDs with get-image-index or get-image.",
  {
    waypoint: z.string().describe('Collection ID (e.g. 1582573), a waypoint URL from a previous call, or the wc= value of an image URL (e.g. 9GRZ-FMD:113331301,113331302,113605501)'),
    collectionId: z.string().regex(/^\d{1,9}$/).optional().describe('Collection ID, only needed with a bare wc= value'),
    imageStart: z.number().int().min(1).optional().describe('First image number to list (default 1)'),
    imageLimit: z.number().int().min(0).max(300).optional().describe('How many image IDs to list (default 0: only the count plus first and last image)'),
  },
  async ({ waypoint, collectionId, imageStart, imageLimit }: { waypoint: string; collectionId?: string; imageStart?: number; imageLimit?: number }) => {
    if (!isAuthenticated()) return { content: [{ type: 'text', text: authRequiredText() }] };
    try {
      const listing = await sessionClient.browseWaypoint(waypoint, collectionId);
      const lines = [`Folder: ${listing.path.join(' > ') || listing.title}`, `Waypoint: ${listing.url}`];
      if (listing.children.length) {
        lines.push('', `Sub-folders (${listing.children.length}):`);
        for (const child of listing.children) lines.push(`- ${child.title}\n    ${child.url}`);
      }
      if (listing.images.length) {
        const first = listing.images[0];
        const last = listing.images[listing.images.length - 1];
        lines.push('', `Images: ${listing.images.length} (first ${first.imageId}, last ${last.imageId})`);
        const start = Math.max(1, imageStart || 1);
        const slice = listing.images.slice(start - 1, start - 1 + (imageLimit || 0));
        for (const image of slice) lines.push(`${image.imageNumber}. ${image.imageId}`);
        if (slice.length) lines.push('', 'Pass an image ID (or this waypoint plus imageNumber) to get-image-index or get-image.');
      }
      if (!listing.children.length && !listing.images.length) lines.push('', 'This folder has no sub-folders or images.');
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error browsing waypoints: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'get-image-index',
  "Read the indexed records on one or more consecutive record images (the viewer's \"Image Index\" tab): entry and page numbers, event dates, the principals with their parents (and grandparents when indexed) and persona IDs for get-record. Walks forward with each image's next link, at the API pace (about 5 s per image), so keep count small; to find a name in a whole book, prefer search-records with filmNumber. Many images have no index at all: those come back empty and still need to be read with get-image.",
  {
    imageId: z.string().optional().describe('Image ID (3:1:...) or ARK URL of the first image'),
    waypoint: z.string().optional().describe('Waypoint (see browse-waypoints), used with imageNumber instead of imageId'),
    imageNumber: z.number().int().min(1).optional().describe('1-based image number inside the waypoint'),
    count: z.number().int().min(1).max(10).optional().describe('How many consecutive images to read (default 1, max 10)'),
    nameFilter: z.string().optional().describe('Only show records naming one of these comma-separated fragments (accents/case ignored), e.g. "symphr,sinfr,simphr"'),
  },
  async (params: { imageId?: string; waypoint?: string; imageNumber?: number; count?: number; nameFilter?: string }) => {
    if (!isAuthenticated()) return { content: [{ type: 'text', text: authRequiredText() }] };
    try {
      const firstId = await sessionClient.resolveImageId(params);
      const pages = await sessionClient.getImageIndexRange(firstId, params.count || 1);
      const lines: string[] = [];
      let shown = 0;
      for (const page of pages) {
        const position = page.imageNumber ? `Image ${page.imageNumber}${page.totalImages ? `/${page.totalImages}` : ''}` : 'Image';
        if (page.error) {
          lines.push(`${position} ${page.imageId}: error — ${page.error}`);
          continue;
        }
        const matching = page.records.filter((record) => recordMatches(record, params.nameFilter));
        const counts = params.nameFilter ? `${matching.length} of ${page.records.length} records match` : `${page.records.length} indexed records`;
        lines.push(`${position} ${page.imageId}${page.restricted ? ' [restricted]' : ''}: ${page.records.length ? counts : 'no index on this image'}`);
        for (const record of matching) lines.push(formatIndexedRecord(record));
        shown += matching.length;
      }
      const lastPage = pages[pages.length - 1];
      const citation = pages.find((page) => page.citation)?.citation;
      if (citation) lines.push('', `Source: ${citation}`);
      if (lastPage?.nextImageId) lines.push(`Next image: ${lastPage.nextImageId} (pass as imageId to continue)`);
      else if (lastPage && !lastPage.error) lines.push('This is the last image of the folder.');
      if (params.nameFilter && !shown) lines.push(`No record on these images names: ${params.nameFilter}. Unindexed entries are not covered.`);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error reading the image index: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'get-image',
  'Return a record image (or a zoomed-in part of it) inline, for reading handwriting. Coordinates are 0-1 fractions of the full scan: x/y is the top-left corner, width/height the size (e.g. x 0.5, width 0.5 is the right-hand page). The output is capped at maxWidth pixels and never upscaled, so crop small to read small writing. enhance: true turns faded ink into high-contrast grayscale. Faster and lighter than download-document.',
  {
    imageId: z.string().optional().describe('Image ID (3:1:...) or ARK URL'),
    waypoint: z.string().optional().describe('Waypoint (see browse-waypoints), used with imageNumber instead of imageId'),
    imageNumber: z.number().int().min(1).optional().describe('1-based image number inside the waypoint'),
    x: z.number().min(0).max(1).optional().describe('Left edge, 0-1 (default 0)'),
    y: z.number().min(0).max(1).optional().describe('Top edge, 0-1 (default 0)'),
    width: z.number().min(0.01).max(1).optional().describe('Crop width, 0-1 (default: to the right edge)'),
    height: z.number().min(0.01).max(1).optional().describe('Crop height, 0-1 (default: to the bottom edge)'),
    maxWidth: z.number().int().min(200).max(3000).optional().describe('Output width cap in pixels (default 1600)'),
    enhance: z.boolean().optional().describe('Grayscale + auto-contrast for faded ink (default false)'),
  },
  async (params: {
    imageId?: string; waypoint?: string; imageNumber?: number;
    x?: number; y?: number; width?: number; height?: number; maxWidth?: number; enhance?: boolean;
  }) => {
    if (!isAuthenticated()) return { content: [{ type: 'text', text: authRequiredText() }] };
    try {
      const imageId = await sessionClient.resolveImageId(params);
      const result = await sessionClient.getImageCrop(imageId, params);
      const data = result.jpeg.toString('base64');
      const { region } = result;
      const text = [
        `Image ${result.imageId} (scan ${result.sourceWidth}x${result.sourceHeight} px)`,
        `Crop: x ${(region.x / result.sourceWidth).toFixed(3)}, y ${(region.y / result.sourceHeight).toFixed(3)}, width ${(region.width / result.sourceWidth).toFixed(3)}, height ${(region.height / result.sourceHeight).toFixed(3)} → ${result.width}x${result.height} px${result.width < region.width ? ` (scaled ${((result.width / region.width) * 100).toFixed(0)}%; crop smaller for full detail)` : ' (full resolution)'}`,
        `Viewer: https://www.familysearch.org/ark:/61903/${result.imageId}`,
      ].join('\n');
      if (data.length > MAX_INLINE_BASE64) {
        return { content: [{ type: 'text', text: `${text}\nThe crop is too large to return inline; lower maxWidth or crop a smaller area.` }] };
      }
      return { content: [{ type: 'text', text }, { type: 'image', data, mimeType: 'image/jpeg' }] } as { content: never[] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error fetching the image: ${formatError(error)}` }] };
    }
  },
);

registerTool(
  'download-document',
  'Download a FamilySearch record scan (original high-resolution JPG, or PDF) and verify its file header on disk. Deduplicates by imageId inside outputDirectory. Pass keep: true to retain on disk; set inline: false (or FAMILYSEARCH_INLINE_IMAGES=false) to skip base64 image output and save tokens.',
  {
    keep: z.boolean().optional().describe('Keep the file on disk after returning (default false unless inline is false, which always keeps the file)'),
    inline: z.boolean().optional().describe('Return base64 image/PDF inline (default follows FAMILYSEARCH_INLINE_IMAGES, true unless disabled). Set false for text-only models to save tokens.'),
    imageId: z.string().optional().describe('FamilySearch 3:1 image ID or its ARK URL; alternatively use dgs plus imageNumber'),
    dgs: z.string().regex(/^\d{1,9}$/).optional().describe('DGS/image group number (use together with imageNumber)'),
    imageNumber: z.number().int().min(1).optional().describe('One-based image number within the DGS'),
    format: z.enum(['jpg', 'pdf-highlights', 'pdf-no-highlights']).optional().describe('jpg is the original high-resolution scan (default)'),
    outputDirectory: z.string().optional().describe('Sub-folder inside the download root (default root: ~/Downloads/familysearch-mcp, override with FAMILYSEARCH_DOWNLOAD_DIR); paths outside the root are rejected'),
    fileName: z.string().optional().describe('Optional file name; unsafe path characters are removed and existing files are never overwritten'),
  },
  async (params) => {
    if (!isAuthenticated()) {
      return { content: [{ type: 'text', text: authRequiredText() }] };
    }
    if (!params.imageId && !(params.dgs && params.imageNumber)) {
      return { content: [{ type: 'text', text: 'Provide imageId, or both dgs and imageNumber.' }] };
    }
    if (params.imageId && (params.dgs || params.imageNumber)) {
      return { content: [{ type: 'text', text: 'Use either imageId or dgs + imageNumber, not both.' }] };
    }
    const includeInline = params.inline ?? DEFAULT_INLINE_IMAGES;
    const keepOnDisk = Boolean(params.keep || !includeInline);
    const { keep: _keep, inline: _inline, ...downloadOptions } = params;
    let outputPath: string | undefined;
    try {
      const result = await downloadDocument(downloadOptions);
      outputPath = result.outputPath;
      const lines = [
        result.alreadyDownloaded
          ? 'FamilySearch document already downloaded (reused verified file).'
          : 'FamilySearch document fetched and verified.',
        `Image ID: ${result.imageId}`,
        `Format: ${result.format}${result.highResolution ? ' (original high resolution)' : ''}`,
        `Size: ${result.bytes} bytes`,
        keepOnDisk ? `Kept on disk at: ${result.outputPath}` : 'Deleted from disk after reading (pass keep: true to keep it).',
        `Viewer: ${result.viewerUrl}`,
      ];
      const content: Array<Record<string, unknown>> = [{ type: 'text', text: lines.join('\n') }];
      if (includeInline) {
        const isPdf = result.format.startsWith('pdf');
        const data = readFileSync(result.outputPath).toString('base64');
        if (data.length > MAX_INLINE_BASE64) {
          lines.push('File is too large to return inline; open it in the viewer instead, or call again with keep: true.');
          content[0] = { type: 'text', text: lines.join('\n') };
        } else {
          content.push(isPdf
            ? { type: 'resource', resource: { uri: result.viewerUrl, mimeType: 'application/pdf', blob: data } }
            : { type: 'image', data, mimeType: 'image/jpeg' });
        }
      }
      return { content } as { content: never[] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error downloading document: ${formatError(error)}` }] };
    } finally {
      if (outputPath && !keepOnDisk) {
        try { rmSync(outputPath, { force: true }); } catch { /* best effort */ }
      }
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('FamilySearch server is running');
}

main().catch((error) => {
  console.error('Fatal error in main():', error);
  process.exit(1);
});
