import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Topbar layout contract.
 *
 * Regression guard for the 1440×900 / 1280×800 overlap: a `min-width: 0` left
 * group plus a `flex-shrink: 0` right group made the bar overflow, so the model
 * switcher collapsed to a bare caret and the left controls painted on top of
 * the right ones. The bar must wrap instead of squeezing, and the switcher must
 * keep a readable minimum width.
 */

const css = readFileSync(
  fileURLToPath(new URL('../src/styles/topbar.css', import.meta.url)),
  'utf8',
);

/** Body of the first rule whose selector list contains `selector`. */
function rule(selector: string): string {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `missing rule for ${selector}`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

test('topbar wraps instead of squeezing its groups', () => {
  const bar = rule('.topbar {');
  assert.match(bar, /flex-wrap:\s*wrap/);
  assert.match(bar, /min-height:\s*44px/);
  assert.doesNotMatch(bar, /^\s*height:\s*44px/m);
  assert.match(rule('.topbar-left {'), /flex-wrap:\s*wrap/);
  assert.match(rule('.topbar-right {'), /flex-wrap:\s*wrap/);
});

test('model switcher keeps a readable minimum width in the topbar', () => {
  const container = rule('.topbar-left > .ces {');
  const trigger = rule('.topbar-left > .ces .ces-trigger {');
  const minWidth = /min-width:\s*(\d+)px/.exec(container);
  assert.ok(minWidth, 'switcher container must declare a px min-width');
  assert.ok(Number(minWidth[1]) >= 110, `switcher min-width too small: ${minWidth[1]}px`);
  assert.match(trigger, /min-width:\s*\d+px/);
  assert.doesNotMatch(container, /min-width:\s*0\b/);
});

test('topbar controls never shrink below their natural width', () => {
  assert.match(rule('.topbar-left > .chip,'), /flex-shrink:\s*0/);
  assert.match(rule('.topbar-right > * {'), /flex-shrink:\s*0/);
  // The wrapped right group stays right-aligned on its own row.
  assert.match(rule('.topbar-right {'), /margin-left:\s*auto/);
});
