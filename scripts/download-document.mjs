#!/usr/bin/env node
import { chromium } from 'playwright';
import { existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, rmSync, statSync, writeFileSync } from 'fs';
import { basename, extname, join } from 'path';
import { BROWSER_LAUNCH_OPTIONS, findBrowserExecutable, isFamilySearchUrl, loadCookies, resolveDownloadDirectory } from './lib.mjs';

const FORMAT_OPTIONS = {
  jpg: { label: 'JPG Only', extension: '.jpg' },
  'pdf-highlights': { label: 'PDF Record Image with Highlights', extension: '.pdf' },
  'pdf-no-highlights': { label: 'PDF Record Image with No Highlights', extension: '.pdf' },
};

function parseImageId(value) {
  const match = String(value || '').match(/3:1:[A-Z0-9-]+/i);
  if (!match) throw new Error('Expected a FamilySearch image ID such as 3:1:3QHK-93G5-35Q3 or an ARK URL containing one.');
  return match[0].toUpperCase();
}

function parseImageLocator(options) {
  if (options.imageId || options.arkUrl) return parseImageId(options.imageId || options.arkUrl);
  const digits = String(options.dgs || '').replace(/\D/g, '');
  const imageNumber = Number(options.imageNumber);
  if (!digits || digits.length > 9 || !Number.isInteger(imageNumber) || imageNumber < 1) {
    throw new Error('Provide imageId, or provide both dgs and a positive imageNumber.');
  }
  return `dgs:${digits.padStart(9, '0')}_${String(imageNumber).padStart(5, '0')}`;
}

function safeFileName(value, imageId, extension) {
  const requested = basename(String(value || '')).replace(/[^a-zA-Z0-9._-]+/g, '-');
  const base = requested || `familysearch-${imageId.replace(/:/g, '-')}`;
  return `${base.replace(/\.(jpg|jpeg|pdf)$/i, '')}${extension}`;
}

function availablePath(directory, fileName) {
  const extension = extname(fileName);
  const stem = fileName.slice(0, -extension.length);
  let candidate = join(directory, fileName);
  let suffix = 1;
  while (existsSync(candidate)) {
    candidate = join(directory, `${stem}-${suffix}${extension}`);
    suffix += 1;
  }
  return candidate;
}

/**
 * Verifies the saved file exists, is non-empty, and starts with valid JPEG or PDF magic bytes.
 * Prevents the silent "Saved" bug where an empty file or HTML error page is treated as a scan.
 */
function verifySavedFile(filePath, formatKey) {
  if (!existsSync(filePath)) {
    throw new Error(`Download reported success, but file was not written to disk: ${filePath}`);
  }
  const stats = statSync(filePath);
  if (stats.size < 64) {
    try { rmSync(filePath, { force: true }); } catch { /* ignore */ }
    throw new Error(`Downloaded file is empty or truncated (${stats.size} bytes) and was removed.`);
  }
  const header = Buffer.alloc(8);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, header, 0, 8, 0);
  } finally {
    closeSync(fd);
  }
  const isPdf = formatKey.startsWith('pdf');
  const valid = isPdf
    ? header.subarray(0, 4).toString('ascii') === '%PDF'
    : header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  if (!valid) {
    try { rmSync(filePath, { force: true }); } catch { /* ignore */ }
    throw new Error(`Downloaded file is not a valid ${isPdf ? 'PDF' : 'JPEG'} (bad file header); removed.`);
  }
  return stats.size;
}

function loadDownloadIndex(directory) {
  const indexPath = join(directory, '.downloads-index.json');
  if (!existsSync(indexPath)) return {};
  try {
    return JSON.parse(readFileSync(indexPath, 'utf8'));
  } catch {
    return {};
  }
}

function saveDownloadIndex(directory, index) {
  const indexPath = join(directory, '.downloads-index.json');
  try {
    writeFileSync(indexPath, JSON.stringify(index, null, 2));
  } catch {
    // Non-fatal; dedup index is best-effort.
  }
}

async function detectViewerBlocker(page) {
  const currentUrl = page.url();
  if (/\/auth\/familysearch\/login|ident\.familysearch\.org/i.test(currentUrl)) {
    return 'Session cookie is invalid or expired. Run login-with-browser again.';
  }
  if (currentUrl && currentUrl !== 'about:blank' && !isFamilySearchUrl(currentUrl)) {
    const host = (() => { try { return new URL(currentUrl).hostname; } catch { return currentUrl; } })();
    return `External partner-hosted image (${host}); FamilySearch cannot download it directly—use manual browser download.`;
  }
  const bodySnippet = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '');
  if (/Pardon Our Interruption|Request unsuccessful\. Incapsula/i.test(bodySnippet)) {
    return 'FamilySearch showed its bot-protection page instead of the image. Paused to avoid an IP block.';
  }
  if (/available at a FamilySearch center|affiliate library|view this image at a FamilySearch/i.test(bodySnippet)) {
    return 'Restricted image (FamilySearch center or affiliate library only); cannot be downloaded remotely.';
  }
  if (/view the image at .*partner|available at .*wvculture|available at Ancestry|available at Findmypast/i.test(bodySnippet)) {
    return 'External partner-hosted image; FamilySearch cannot download it directly—use manual browser download.';
  }
  return null;
}

async function main() {
  const options = JSON.parse(process.argv[2] || '{}');
  const formatKey = options.format || 'jpg';
  let imageId = parseImageLocator(options);
  const format = FORMAT_OPTIONS[formatKey];
  if (!format) throw new Error(`Unsupported format: ${formatKey}`);

  const outputDirectory = resolveDownloadDirectory(options.outputDirectory);
  mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });

  // Deduplicate by imageId + format inside the target outputDirectory when keeping files.
  const dedupKey = `${imageId}|${formatKey}`;
  const downloadIndex = loadDownloadIndex(outputDirectory);
  const existingEntry = !imageId.startsWith('dgs:') ? downloadIndex[dedupKey] : null;
  if (options.deduplicate !== false && existingEntry?.outputPath && existsSync(existingEntry.outputPath)) {
    try {
      const bytes = verifySavedFile(existingEntry.outputPath, formatKey);
      process.stdout.write(JSON.stringify({
        imageId,
        format: formatKey,
        outputPath: existingEntry.outputPath,
        bytes,
        viewerUrl: `https://www.familysearch.org/ark:/61903/${imageId}?view=fullText&lang=en`,
        highResolution: formatKey === 'jpg',
        alreadyDownloaded: true,
      }));
      return;
    } catch {
      // Existing file was invalid/removed; fall through and re-download.
    }
  }

  const executablePath = findBrowserExecutable();
  if (!executablePath) throw new Error('No supported Brave, Chromium, or Chrome browser found.');

  const browser = await chromium.launch({ executablePath, ...BROWSER_LAUNCH_OPTIONS });

  try {
    const context = await browser.newContext({ viewport: null, acceptDownloads: true });
    await context.addCookies(loadCookies());
    const page = await context.newPage();
    if (imageId.startsWith('dgs:')) {
      const match = imageId.match(/^dgs:(\d{9})_(\d{5})$/);
      if (!match) throw new Error(`Invalid DGS image locator: ${imageId}`);
      const [, dgs, paddedImageNumber] = match;
      const imageNumber = Number(paddedImageNumber);
      const filmDataPromise = page.waitForResponse(
        (response) => response.url().endsWith('/search/filmdatainfo/film-data') && response.status() === 200,
        { timeout: 90_000 },
      );
      await page.goto(`https://www.familysearch.org/en/search/film/${dgs}?lang=en&i=0`, {
        waitUntil: 'domcontentloaded',
        timeout: 90_000,
      });
      if (/\/auth\/familysearch\/login|ident\.familysearch\.org/i.test(page.url())) {
        throw new Error('Session cookie is invalid or expired. Run login-with-browser again.');
      }
      const filmData = await (await filmDataPromise).json();
      const imageUrl = Array.isArray(filmData.images) ? filmData.images[imageNumber - 1] : undefined;
      if (!imageUrl) throw new Error(`DGS ${dgs} has no image ${imageNumber}.`);
      imageId = parseImageId(imageUrl);
    }

    const outputPath = availablePath(outputDirectory, safeFileName(options.fileName, imageId, format.extension));
    const viewerUrl = `https://www.familysearch.org/ark:/61903/${imageId}?view=fullText&lang=en`;
    await page.goto(viewerUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // Poll briefly for either the Download button OR a blocker (login redirect,
    // restricted center-only banner, external partner host, or bot challenge)
    // so un-downloadable images fail in ~5-10s instead of hanging for 90s.
    const downloadButton = page.getByRole('button', { name: /^download$/i }).first();
    const waitDeadline = Date.now() + 45_000;
    let ready = false;
    while (Date.now() < waitDeadline) {
      if (await downloadButton.isVisible().catch(() => false)) {
        ready = true;
        break;
      }
      const blocker = await detectViewerBlocker(page);
      if (blocker) throw new Error(blocker);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!ready) {
      const blocker = await detectViewerBlocker(page);
      if (blocker) throw new Error(blocker);
      throw new Error(`Timed out waiting for Download button on ${viewerUrl} (may be restricted or partner-hosted).`);
    }

    await downloadButton.click();

    const dialog = page.getByRole('dialog').filter({ hasText: 'Customize your download option' });
    await dialog.waitFor({ state: 'visible', timeout: 30_000 });
    await dialog.getByLabel(format.label, { exact: true }).check();

    const downloadPromise = page.waitForEvent('download', { timeout: 120_000 });
    await dialog.getByRole('button', { name: /^download$/i }).click();
    const download = await downloadPromise;
    await download.saveAs(outputPath);
    const failure = await download.failure();
    if (failure) {
      try { rmSync(outputPath, { force: true }); } catch { /* ignore */ }
      throw new Error(`FamilySearch download failed: ${failure}`);
    }

    const bytes = verifySavedFile(outputPath, formatKey);
    downloadIndex[`${imageId}|${formatKey}`] = { outputPath, bytes, savedAt: new Date().toISOString() };
    saveDownloadIndex(outputDirectory, downloadIndex);

    process.stdout.write(JSON.stringify({
      imageId,
      format: formatKey,
      outputPath,
      bytes,
      viewerUrl,
      highResolution: formatKey === 'jpg',
      alreadyDownloaded: false,
    }));
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
