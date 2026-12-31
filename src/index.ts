#!/usr/bin/env node
import {decodeAnnotatedPageContent, convertToMarkdown, parseProtoToAST} from './decode.ts';
import type {AnnotatedPageContent, DOMSnapshot} from './decode.ts';

export {decodeAnnotatedPageContent, convertToMarkdown, parseProtoToAST};
export type {ConvertToMarkdownOptions, DOMSnapshot, DOMSnapshotDocument, DOMSnapshotNodeTree} from './decode.ts';

export interface PageCapture {
  content: string;
  proto: AnnotatedPageContent;
  domSnapshot: DOMSnapshot;
}

export async function capturePage(url: string): Promise<PageCapture> {
  const {chromium} = await import('playwright');
  let browser;
  try {
    try {
      browser = await chromium.launch({channel: 'chromium'});
    } catch (launchError) {
      if (launchError instanceof Error && launchError.message.includes("Executable doesn't exist")) {
        throw new Error(
          `${launchError.message}\n\nTip: install only Chromium (skipping Firefox/WebKit) with:\n    npx playwright install chromium`,
          {cause: launchError},
        );
      }
      throw launchError;
    }
    const context = await browser.newContext();
    const page = await context.newPage();

    // Create a CDP session to the page
    const client = await page.context().newCDPSession(page);

    // Enable the Page domain for experimental commands
    await client.send('Page.enable');

    const response = await page.goto(url, {waitUntil: 'load'});
    if (!response || !response.ok()) {
      throw new Error(`HTTP error! status: ${response ? response.status() : 'unknown'} when fetching ${url}`);
    }

    // Flush any pending initial lifecycle update after `load`: `rAF` enters the
    // frame before style/layout/paint, and `setTimeout(0)` runs in the first task
    // after rendering + DidFinishPostLifecycleSteps commit (no extra vsync), so
    // AIPageContentAgent::GetAIPageContent runs synchronously where
    // ScopedForceActivatableDisplayLocks can unlock <details> / hidden=until-found.
    await page.evaluate(() => new Promise<void>(resolve => {
      requestAnimationFrame(() => setTimeout(() => resolve(), 0));
    }));

    // Capture AnnotatedPageContent and DOMSnapshot together with zero DOM mutation
    const [{content}, domSnapshot] = await Promise.all([
      client.send('Page.getAnnotatedPageContent'),
      client.send('DOMSnapshot.captureSnapshot', {computedStyles: []}),
    ]);

    await browser.close();
    return {
      content,
      proto: decodeAnnotatedPageContent(content),
      domSnapshot,
    };
  } catch (error) {
    if (browser) await browser.close();
    throw error;
  }
}

function outputResult(proto: AnnotatedPageContent, toMarkdown: boolean, domSnapshot?: DOMSnapshot) {
  if (toMarkdown) {
    console.log(convertToMarkdown(proto, {domSnapshot}));
  } else {
    console.log(JSON.stringify(proto, null, 2));
  }
}

// Check if running as a standalone script
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';

const isMain = process.argv[1] && (
  fileURLToPath(import.meta.url) === process.argv[1] ||
  fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])
);

if (isMain) {
  const toMarkdown = !process.argv.includes('--json');
  const isBase64Stdin = process.argv.includes('--base64-stdin');

  if (isBase64Stdin) {
    let base64Data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      base64Data += chunk;
    });
    process.stdin.on('end', () => {
      try {
        const decodedProto = decodeAnnotatedPageContent(base64Data.trim());
        outputResult(decodedProto, toMarkdown);
      } catch (err) {
        console.error('Error decoding base64:', (err as Error).message);
        process.exit(1);
      }
    });
  } else {
    const url = process.argv.find(arg => arg.startsWith('http') || arg.startsWith('file'));

    if (!url) {
      console.log(`
Usage (URL fetches via Playwright): chromium-clean-markdown [--json] <URL>
Usage (Base64 stdin bypasses Playwright): chromium-clean-markdown --base64-stdin [--json] < base64.txt

Example (Outputs Markdown): chromium-clean-markdown https://www.debugbear.com/blog/content-visibility-api
Example (Outputs JSON): chromium-clean-markdown --json https://www.debugbear.com/blog/content-visibility-api
      `);
      process.exit(1);
    }

    capturePage(url)
      .then(({proto, domSnapshot}) => {
        outputResult(proto, toMarkdown, domSnapshot);
      })
      .catch(err => {
        console.error('Error:', err.message);
        process.exit(1);
      });
  }
}
