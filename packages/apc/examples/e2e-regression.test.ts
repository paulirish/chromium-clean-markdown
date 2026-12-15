import assert from 'node:assert';
import test from 'node:test';
import {
  AnnotatedRole,
  ClickabilityReason,
  ContentAttributeType,
  InteractionDisabledReason,
  RedactionDecision,
  extractAllText,
  findContentRoot,
  findNodesByRole,
} from 'chromium-annotated-page-content';
import type {ContentNode, DOMSnapshotIndex} from 'chromium-annotated-page-content';
import {captureApc, collectScopedLabels, launchChromium, walkApc} from './_cdp.ts';

function findNodeByDomId(
  root: ContentNode | undefined,
  dom: DOMSnapshotIndex,
  targetId: string,
): ContentNode | undefined {
  let match: ContentNode | undefined;
  walkApc(root, 'main', node => {
    if (dom.getForContentNode(node)?.getAttribute('id') === targetId) {
      match = node;
      return false;
    }
  });
  return match;
}

test('APC layout & actionability invariants hold across wrapper/CSS refactors', async () => {
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    const client = await page.context().newCDPSession(page);

    await page.setContent(
      `<!doctype html>
      <html lang="en">
      <body>
        <nav><a href="/pricing">Pricing</a></nav>
        <div class="tw-shell">
          <main>
            <h1>Checkout</h1>
            <p>Review your subscription order and complete billing.</p>
            <p>Detailed terms keep primary content dominant over navigation chrome.</p>
            <details>
              <summary>Tax</summary>
              <p>Estimated tax: $0.00</p>
            </details>
            <form>
              <label for="email">Work Email</label>
              <input id="email" type="email" value="dev@example.com" />
              <label for="pin">PIN</label>
              <input id="pin" type="password" value="" />
              <button id="menu-btn" aria-expanded="false" type="button">Options</button>
              <div id="panel" hidden>Coupon applied</div>
              <button id="modal-btn" type="button">Modal</button>
              <button id="pay-btn" type="submit">Pay Now</button>
            </form>
            <dialog id="dlg">
              <h2>Billing Options</h2>
              <button type="button">Done</button>
            </dialog>
          </main>
        </div>
        <footer>Footer links</footer>
        <script>
          document.getElementById('menu-btn').onclick = () => {
            document.getElementById('menu-btn').setAttribute('aria-expanded', 'true');
            document.getElementById('panel').hidden = false;
          };
          document.getElementById('modal-btn').onclick = () => document.getElementById('dlg').showModal();
        </script>
      </body>
      </html>`,
      {waitUntil: 'load'},
    );

    // 1. Primary content isolation + hidden <details> extraction (unlocked natively by Blink)
    const initial = await captureApc(page, client);
    assert.ok(initial.apc.rootNode);

    const primaryRoot = findContentRoot(initial.apc.rootNode);
    assert.ok(primaryRoot.contentAttributes?.annotatedRoles.includes(AnnotatedRole.MAIN));

    const mainText = extractAllText(primaryRoot);
    assert.ok(mainText.includes('Review your subscription order'));
    assert.ok(!mainText.includes('Pricing') && !mainText.includes('Footer links'));

    const hiddenDetails = findNodesByRole(primaryRoot, AnnotatedRole.CONTENT_HIDDEN);
    assert.strictEqual(hiddenDetails.length, 1);
    assert.ok(extractAllText(hiddenDetails[0]).includes('$0.00'));

    // 2. Primary CTA reachability & non-empty viewport box check
    const payAttrs = findNodeByDomId(initial.apc.rootNode, initial.dom, 'pay-btn')?.contentAttributes;
    assert.strictEqual(payAttrs?.interactionInfo?.isTabbable, true);
    assert.deepStrictEqual(payAttrs?.interactionInfo?.interactionDisabledReasons, []);
    assert.ok((payAttrs?.geometry?.visibleBoundingBox?.width ?? 0) > 24);

    // 3. PII redaction & <label for> association after populating password field
    await page.fill('#pin', '987654');
    const afterPin = await captureApc(page, client);

    const pinNode = findNodeByDomId(afterPin.apc.rootNode, afterPin.dom, 'pin');
    assert.strictEqual(
      pinNode?.contentAttributes?.redactionDecision,
      RedactionDecision.REDACTED_HAS_BEEN_PASSWORD,
    );

    const emailNode = findNodeByDomId(afterPin.apc.rootNode, afterPin.dom, 'email');
    const labels = collectScopedLabels(afterPin.apc.rootNode, 'main');
    assert.strictEqual(
      labels.get(`main:${emailNode?.contentAttributes?.commonAncestorDomNodeId}`),
      'Work Email',
    );

    // 4. Inline disclosure flips ClickabilityReason to ARIA_EXPANDED_TRUE
    await page.click('#menu-btn');
    const afterDisclosure = await captureApc(page, client);
    const menuBtn = findNodeByDomId(afterDisclosure.apc.rootNode, afterDisclosure.dom, 'menu-btn');
    assert.ok(
      menuBtn?.contentAttributes?.interactionInfo?.clickabilityReasons.includes(
        ClickabilityReason.ARIA_EXPANDED_TRUE,
      ),
    );

    // 5. showModal() exposes DIALOG_MODAL and marks background CTA inert (POINTER_EVENTS_NONE)
    await page.click('#modal-btn');
    const afterModal = await captureApc(page, client);

    let modalText = '';
    walkApc(afterModal.apc.rootNode, 'main', node => {
      if (node.contentAttributes?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL) {
        modalText = extractAllText(node);
      }
    });
    assert.ok(modalText.includes('Billing Options'));

    const payBehindModal = findNodeByDomId(afterModal.apc.rootNode, afterModal.dom, 'pay-btn');
    assert.ok(
      payBehindModal?.contentAttributes?.interactionInfo?.interactionDisabledReasons.includes(
        InteractionDisabledReason.POINTER_EVENTS_NONE,
      ),
    );
  } finally {
    await browser.close();
  }
});
