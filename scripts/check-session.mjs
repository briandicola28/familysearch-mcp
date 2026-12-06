#!/usr/bin/env node
/**
 * Pre-flight FamilySearch session check for unattended runners (overnight / afternoon).
 * Validates ~/.familysearch-mcp/config.json against /platform/users/current without
 * launching a browser.
 *
 * Exits 0 if authenticated, 2 if expired/missing (interactive login needed), 1 on network error.
 */
import { existsSync, readFileSync } from 'fs';
import { configPath } from './lib.mjs';

function loadConfig() {
  if (!existsSync(configPath)) return null;
  try {
    return JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
}

async function validateToken(sessionId) {
  if (!sessionId) return { ok: false, status: 401 };
  try {
    const response = await fetch('https://www.familysearch.org/platform/users/current', {
      headers: {
        Accept: 'application/x-fs-v1+json',
        Authorization: `Bearer ${sessionId}`,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36',
      },
      redirect: 'manual',
    });
    if (!response.ok) return { ok: false, status: response.status };
    const data = await response.json();
    const user = data?.users?.[0];
    if (!user) return { ok: false, status: 401 };
    return { ok: true, displayName: user.displayName || user.contactName || 'user', personId: user.personId || '' };
  } catch (error) {
    return { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

async function main() {
  const config = loadConfig();
  if (!config?.sessionId) {
    console.error('No saved FamilySearch session found. Run: cd /Users/briandicola/tools/familysearch-mcp && npm run login');
    process.exit(2);
  }

  const check = await validateToken(config.sessionId);
  if (check.ok) {
    console.log(`FamilySearch session valid (${check.displayName}${check.personId ? `, ${check.personId}` : ''}).`);
    process.exit(0);
  }
  if (check.status === 0) {
    console.error(`Network error validating FamilySearch session: ${check.error}`);
    process.exit(1);
  }

  console.error(`FamilySearch session expired/invalid (HTTP ${check.status}). Run: cd /Users/briandicola/tools/familysearch-mcp && npm run login`);
  process.exit(2);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
