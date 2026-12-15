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
import type {ContentNode} from 'chromium-annotated-page-content';
import {captureApc, collectScopedLabels, launchChromium, walkApc} from './_cdp.ts';

test('APC layout & actionability invariants hold across wrapper/CSS refactors', async () => {
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    const client = await page.context().newCDPSession(page);

    await page.setContent(`<!doctype html><html><body>
      <nav><a href="/pricing">Pricing</a></nav>
      <div class="tw-shell"><main>
        <h1>Checkout</h1>
        <p>Review your subscription order and complete billing.</p>
        <p>Detailed terms keep primary content dominant over navigation chrome.</p>
        <details><summary>Tax</summary><p>Estimated tax: $0.00</p></details>
        <form>
          <label for="email">Work Email</label><input id="email" type="email" value="dev@example.com" />
          <label for="pin">PIN</label><input id="pin" type="password" value="" />
          <button id="menu-btn" aria-expanded="false" type="button">Options</button>
          <div id="panel" hidden>Coupon applied</div>
          <button id="modal-btn" type="button">Modal</button>
          <button id="pay-btn" type="submit">Pay Now</button>
        </form>
        <dialog id="dlg"><h2>Billing Options</h2><button type="button">Done</button></dialog>
      </main></div>
      <footer>Footer links</footer>
      <script>
        document.getElementById('menu-btn').onclick = () => {
          document.getElementById('menu-btn').setAttribute('aria-expanded', 'true');
          document.getElementById('panel').hidden = false;
        };
        document.getElementById('modal-btn').onclick = () => document.getElementById('dlg').showModal();
      </script>
    </body></html>`, {waitUntil: 'load'});

    // 1. Primary content isolation + hidden <details> extraction
    const s1 = await captureApc(page, client);
    assert.ok(s1.apc.rootNode);
    const primary = findContentRoot(s1.apc.rootNode);
    assert.ok(primary.contentAttributes?.annotatedRoles.includes(AnnotatedRole.MAIN));
    const mainText = extractAllText(primary);
    assert.ok(mainText.includes('Review your subscription order'));
    assert.ok(!mainText.includes('Pricing') && !mainText.includes('Footer links'));
    assert.ok(extractAllText(findNodesByRole(primary, AnnotatedRole.CONTENT_HIDDEN)[0]).includes('$0.00'));

    const findById = (root: ContentNode | undefined, dom: typeof s1.dom, id: string): ContentNode | undefined => {
      let match: ContentNode | undefined;
      walkApc(root, 'main', n => {
        if (dom.getForContentNode(n)?.getAttribute('id') === id) { match = n; return false; }
      });
      return match;
    };

    // 2. Primary CTA reachability & box check
    const pay = findById(s1.apc.rootNode, s1.dom, 'pay-btn')?.contentAttributes;
    assert.strictEqual(pay?.interactionInfo?.isTabbable, true);
    assert.deepStrictEqual(pay?.interactionInfo?.interactionDisabledReasons, []);
    assert.ok((pay?.geometry?.visibleBoundingBox?.width ?? 0) > 24);

    // 3. Redaction & <label for> wiring after typing secret
    await page.fill('#pin', '987654');
    const s2 = await captureApc(page, client);
    assert.strictEqual(findById(s2.apc.rootNode, s2.dom, 'pin')?.contentAttributes?.redactionDecision, RedactionDecision.REDACTED_HAS_BEEN_PASSWORD);
    const emailNode = findById(s2.apc.rootNode, s2.dom, 'email');
    assert.strictEqual(collectScopedLabels(s2.apc.rootNode, 'main').get(`main:${emailNode?.contentAttributes?.commonAncestorDomNodeId}`), 'Work Email');

    // 4. Inline disclosure flips ARIA_EXPANDED_TRUE
    await page.click('#menu-btn');
    const s3 = await captureApc(page, client);
    assert.ok(findById(s3.apc.rootNode, s3.dom, 'menu-btn')?.contentAttributes?.interactionInfo?.clickabilityReasons.includes(ClickabilityReason.ARIA_EXPANDED_TRUE));

    // 5. showModal() exposes DIALOG_MODAL and marks background CTA POINTER_EVENTS_NONE
    await page.click('#modal-btn');
    const s4 = await captureApc(page, client);
    let modalText = '';
    walkApc(s4.apc.rootNode, 'main', n => {
      if (n.contentAttributes?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL) modalText = extractAllText(n);
    });
    assert.ok(modalText.includes('Billing Options'));
    assert.ok(findById(s4.apc.rootNode, s4.dom, 'pay-btn')?.contentAttributes?.interactionInfo?.interactionDisabledReasons.includes(InteractionDisabledReason.POINTER_EVENTS_NONE));
  } finally {
    await browser.close();
  }
});
