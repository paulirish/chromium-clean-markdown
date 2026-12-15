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
  findNodeByRoles,
  findNodesByRole,
} from 'chromium-annotated-page-content';
import type {ContentNode} from 'chromium-annotated-page-content';
import {captureApc, launchChromium} from './_cdp.ts';

function walkNodes(root: ContentNode, visit: (node: ContentNode) => void): void {
  visit(root);
  for (const child of root.childrenNodes || []) {
    walkNodes(child, visit);
  }
}

test('E2E regression invariants stay green across wrapper/CSS refactors', async () => {
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    const client = await page.context().newCDPSession(page);
    await client.send('Page.enable');

    await page.setContent(
      `<!doctype html>
      <html lang="en">
      <head><meta charset="utf-8"><title>App Checkout E2E</title></head>
      <body>
        <nav aria-label="Primary"><a href="/pricing">Pricing</a></nav>
        <div class="ad-slot ad-banner" style="width: 300px; height: 90px;">Buy Now Ad</div>
        <div class="arbitrary-tailwind-wrapper p-4">
          <main>
            <h1>Checkout</h1>
            <p>Review your subscription order and complete billing.</p>
            <p>Detailed terms and breakdown keep primary content dominant.</p>
            <details>
              <summary>Tax breakdown</summary>
              <p>Estimated tax: $0.00</p>
            </details>
            <form name="payment">
              <label for="email">Work Email</label>
              <input id="email" type="email" value="dev@example.com" required />
              <label for="pin">Security PIN</label>
              <input id="pin" type="password" value="" required />
              <button id="menu-btn" aria-expanded="false" aria-controls="options-panel" type="button">Options</button>
              <div id="options-panel" hidden>Coupon code applied</div>
              <button id="open-modal-btn" type="button">Billing Modal</button>
              <button id="submit-order" type="submit">Pay Now</button>
            </form>
            <dialog id="options-modal">
              <h2>Billing Options</h2>
              <button id="close-modal" type="button">Done</button>
            </dialog>
          </main>
        </div>
        <footer>Footer links</footer>
        <script>
          const menuBtn = document.getElementById('menu-btn');
          const panel = document.getElementById('options-panel');
          const modal = document.getElementById('options-modal');
          menuBtn.addEventListener('click', () => {
            menuBtn.setAttribute('aria-expanded', 'true');
            panel.hidden = false;
          });
          document.getElementById('open-modal-btn').addEventListener('click', () => {
            modal.showModal();
          });
        </script>
      </body>
      </html>`,
      {waitUntil: 'load'},
    );

    // 1. Structural & content root invariants (wrapper-resilient)
    const initial = await captureApc(page, client);
    assert.ok(initial.apc.rootNode, 'APC rootNode should exist');
    const primary = findContentRoot(initial.apc.rootNode);
    assert.ok(primary.contentAttributes?.annotatedRoles.includes(AnnotatedRole.MAIN));
    const mainText = extractAllText(primary);
    assert.ok(mainText.includes('Review your subscription order'));
    assert.ok(!mainText.includes('Pricing'), 'Nav links should remain outside primary content root');
    assert.ok(!mainText.includes('Footer links'), 'Footer should remain outside primary content root');

    // Collapsed <details> is unlocked natively by Blink during APC extraction
    const hiddenCallouts = findNodesByRole(primary, AnnotatedRole.CONTENT_HIDDEN);
    assert.strictEqual(hiddenCallouts.length, 1);
    assert.ok(extractAllText(hiddenCallouts[0]).includes('Estimated tax: $0.00'));

    // 2. Primary CTA actionability & visibility invariant
    let payButton: ContentNode | undefined;
    walkNodes(initial.apc.rootNode, node => {
      const domNode = initial.dom.getForContentNode(node);
      if (domNode?.getAttribute('id') === 'submit-order') {
        payButton = node;
      }
    });
    assert.ok(payButton?.contentAttributes?.interactionInfo, 'Pay button should have interactionInfo');
    assert.strictEqual(payButton.contentAttributes.interactionInfo.isTabbable, true);
    assert.strictEqual(payButton.contentAttributes.interactionInfo.isDisabled, false);
    assert.deepStrictEqual(
      payButton.contentAttributes.interactionInfo.interactionDisabledReasons,
      [],
    );
    const vis = payButton.contentAttributes.geometry?.visibleBoundingBox;
    assert.ok(vis && vis.width >= 24 && vis.height >= 20, 'Pay button should have non-empty visible box');

    // 3. Redaction & label wiring check after typing a sensitive secret
    await page.fill('#pin', '987654');
    const afterPin = await captureApc(page, client);
    let pinNode: ContentNode | undefined;
    let emailNode: ContentNode | undefined;
    const labelsByTarget = new Map<number, ContentNode>();
    if (afterPin.apc.rootNode) {
      walkNodes(afterPin.apc.rootNode, node => {
        const id = afterPin.dom.getForContentNode(node)?.getAttribute('id');
        if (id === 'pin') pinNode = node;
        if (id === 'email') emailNode = node;
        const targetId = node.contentAttributes?.labelForDomNodeId;
        if (targetId) labelsByTarget.set(targetId, node);
      });
    }
    assert.strictEqual(
      pinNode?.contentAttributes?.redactionDecision,
      RedactionDecision.REDACTED_HAS_BEEN_PASSWORD,
      'Populated password field must be redacted by Chromium',
    );
    assert.strictEqual(
      emailNode?.contentAttributes?.redactionDecision,
      RedactionDecision.NO_REDACTION_NECESSARY,
    );
    const emailDomId = emailNode?.contentAttributes?.commonAncestorDomNodeId;
    assert.ok(emailDomId, 'Email control should expose commonAncestorDomNodeId');
    const emailLabelNode = labelsByTarget.get(emailDomId);
    assert.ok(emailLabelNode, 'A <label> node should wire labelForDomNodeId to the email control');
    assert.strictEqual(extractAllText(emailLabelNode).trim(), 'Work Email');

    // 4. Inline disclosure contract: ARIA_EXPANDED_FALSE -> ARIA_EXPANDED_TRUE
    await page.click('#menu-btn');
    const afterExpand = await captureApc(page, client);
    assert.ok(afterExpand.apc.rootNode);
    let menuBtnNode: ContentNode | undefined;
    walkNodes(afterExpand.apc.rootNode, node => {
      if (afterExpand.dom.getForContentNode(node)?.getAttribute('id') === 'menu-btn') {
        menuBtnNode = node;
      }
    });
    assert.ok(
      menuBtnNode?.contentAttributes?.interactionInfo?.clickabilityReasons.includes(
        ClickabilityReason.ARIA_EXPANDED_TRUE,
      ),
      'Menu button should flip to ARIA_EXPANDED_TRUE',
    );

    // 5. Modal state contract: DIALOG_MODAL appears & background becomes inert (POINTER_EVENTS_NONE)
    await page.click('#open-modal-btn');
    const afterModal = await captureApc(page, client);
    assert.ok(afterModal.apc.rootNode);

    let modalNode: ContentNode | undefined;
    let payBehindModal: ContentNode | undefined;
    walkNodes(afterModal.apc.rootNode, node => {
      if (node.contentAttributes?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL) {
        modalNode = node;
      }
      if (afterModal.dom.getForContentNode(node)?.getAttribute('id') === 'submit-order') {
        payBehindModal = node;
      }
    });
    assert.ok(modalNode, 'Clicking Billing Modal should expose a DIALOG_MODAL node in APC');
    assert.ok(extractAllText(modalNode).includes('Billing Options'));
    assert.ok(
      payBehindModal?.contentAttributes?.interactionInfo?.interactionDisabledReasons.includes(
        InteractionDisabledReason.POINTER_EVENTS_NONE,
      ),
      'Inert background CTA should report POINTER_EVENTS_NONE while modal is open',
    );

    // Confirm landmark helper also matches root sanity check
    assert.ok(findNodeByRoles(afterModal.apc.rootNode, [AnnotatedRole.MAIN]));
  } finally {
    await browser.close();
  }
});
