import type { SlideElement } from '@shared/deck.js';
import { checkerMask, checkerSize, clampWipe, MAX_CHECKER_SIZE, MIN_CHECKER_SIZE, wipeClipPath, wipeOf } from '@shared/compare.js';
import { isolatePointer, suppressNextClick } from './pointerIsolation.js';

/**
 * The before/after wipe, as pixels (the model is in shared/compare.ts).
 *
 * The upper layer's media body is clipped to the left of the divider, and the
 * divider itself -- a line with a round handle -- is a child of the same
 * element, so it moves, rotates and Morphs with the box. The clip goes on the
 * body rather than on the wrapper because a clip on the wrapper would cut the
 * handle in half; the media frame overlay stays unclipped, so a bordered wipe
 * is framed as one picture.
 *
 * Every surface that draws a slide shows the divider where the deck says:
 * the editor canvas, thumbnails, the PDF. Only the player makes it draggable
 * (`mountWipeDrag`), and a drag there moves the divider on screen without
 * editing the deck -- presenting is not editing.
 */

const DIVIDER_CLASS = 'wipe-divider';
const CONTROLS_CLASS = 'comparison-controls';

type MediaElement = Extract<SlideElement, { type: 'image' | 'video' }>;
interface CheckerState { size: number; inverted: boolean }

/** The current slide's transient comparison settings, never written into a deck. */
export interface ComparisonState {
  checkers: Map<string, CheckerState>;
  wipes: Map<string, number>;
}

export function newComparisonState(): ComparisonState {
  return { checkers: new Map(), wipes: new Map() };
}

/**
 * Draw, move or remove the wipe on a rendered media element. Called from
 * `syncMediaFrame`, which both the full render and the editor's in-place
 * patch go through, so the two can never disagree about it.
 */
export function syncWipe(
  node: HTMLElement,
  el: MediaElement,
  body: HTMLElement | SVGElement | null,
): void {
  const fraction = wipeOf(el);
  let divider = node.querySelector<HTMLElement>(`:scope > .${DIVIDER_CLASS}`);
  if (fraction !== null && el.wipeSlider === true) node.dataset.wipeSlider = 'true';
  else delete node.dataset.wipeSlider;
  const board = el.compare === 'checkerboard';
  if (board) {
    node.dataset.checkerSize = String(checkerSize(el.checkerSize));
    node.dataset.checkerInvert = String(el.checkerInvert === true);
    placeChecker(body, checkerSize(el.checkerSize), el.checkerInvert === true);
  } else {
    delete node.dataset.checkerSize;
    delete node.dataset.checkerInvert;
    for (const property of ['mask-image', 'mask-size', 'mask-repeat']) body?.style.removeProperty(property);
  }
  if (fraction === null) {
    divider?.remove();
    body?.style.removeProperty('clip-path');
    return;
  }
  if (!divider) {
    divider = document.createElement('div');
    divider.className = DIVIDER_CLASS;
    divider.setAttribute('aria-hidden', 'true');
    const handle = document.createElement('div');
    handle.className = 'wipe-handle';
    // Two chevrons pointing apart: the conventional "drag sideways" mark.
    handle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">'
      + '<path d="M9.5 6.5 4 12l5.5 5.5M14.5 6.5 20 12l-5.5 5.5" fill="none" '
      + 'stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    divider.appendChild(handle);
  }
  // Always last, after the media frame overlay, in the patch path as in a
  // fresh render: the render invariants compare the two child for child.
  node.appendChild(divider);
  placeWipe(node, fraction, body);
}

/** The element's media body: its first child that is not decoration. */
function wipeBody(node: HTMLElement): HTMLElement | SVGElement | null {
  for (const child of node.children) {
    if (['media-border-overlay', DIVIDER_CLASS, CONTROLS_CLASS].some((name) => child.classList.contains(name))) continue;
    if (child.tagName.toLowerCase() === 'svg' && child.querySelector('filter')) continue;
    return child as HTMLElement | SVGElement;
  }
  return null;
}

function placeChecker(body: HTMLElement | SVGElement | null, size: number, inverted: boolean): void {
  if (!body) return;
  body.style.setProperty('mask-image', checkerMask(inverted));
  body.style.setProperty('mask-size', `${size * 2}px ${size * 2}px`);
  body.style.setProperty('mask-repeat', 'repeat');
}

function createControls(node: HTMLElement, className: string): HTMLDivElement {
  const bar = document.createElement('div');
  bar.className = `${CONTROLS_CLASS} ${className}`;
  // Keep native range pointer/keyboard defaults, but do not navigate the deck.
  for (const type of ['click', 'dblclick', 'auxclick', 'pointerdown', 'pointerup',
    'mousedown', 'mouseup', 'keydown', 'keyup', 'change', 'input']) {
    bar.addEventListener(type, (event) => event.stopPropagation());
  }
  node.appendChild(bar);
  return bar;
}

function rangeControl(bar: HTMLElement, labelText: string, description: string,
  min: number, max: number, value: number): HTMLInputElement {
  const label = document.createElement('label');
  label.textContent = labelText;
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.value = String(value);
  input.setAttribute('aria-label', description);
  label.appendChild(input);
  bar.appendChild(label);
  return input;
}

function mountCheckerboards(root: HTMLElement, state: ComparisonState): Array<() => void> {
  // The player rewrites the element's class list as timeline steps apply.
  return [...root.querySelectorAll<HTMLElement>('.element[data-checker-size][data-checker-invert]')].map((node) => {
    const bar = createControls(node, 'checkerboard-controls');
    const id = node.dataset.elementId!;
    const value = state.checkers.get(id) ?? {
      size: checkerSize(Number(node.dataset.checkerSize)), inverted: node.dataset.checkerInvert === 'true',
    };
    const size = rangeControl(bar, 'Tile size', 'Checkerboard tile size', MIN_CHECKER_SIZE, MAX_CHECKER_SIZE, value.size);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.textContent = 'Invert';
    toggle.setAttribute('aria-label', 'Invert checkerboard');
    const update = (): void => {
      value.size = checkerSize(size.valueAsNumber);
      state.checkers.set(id, value);
      toggle.setAttribute('aria-pressed', String(value.inverted));
      placeChecker(wipeBody(node), value.size, value.inverted);
    };
    size.addEventListener('input', update);
    toggle.addEventListener('click', () => {
      value.inverted = !value.inverted;
      update();
    });
    bar.appendChild(toggle);
    update();
    return () => bar.remove();
  });
}

/** Put the divider at `fraction` of the box's width and clip the upper layer to match. */
export function placeWipe(
  node: HTMLElement,
  fraction: number,
  body: HTMLElement | SVGElement | null = wipeBody(node),
): void {
  const at = clampWipe(fraction);
  if (body) body.style.clipPath = wipeClipPath(at);
  const divider = node.querySelector<HTMLElement>(`:scope > .${DIVIDER_CLASS}`);
  if (divider) divider.style.left = `${Math.round(at * 10000) / 100}%`;
  const range = node.querySelector<HTMLInputElement>(':scope > .wipe-slider-controls input');
  if (range) range.value = String(Math.round(at * 100));
}

/**
 * The fraction of `node`'s width under a pointer, in the element's own frame:
 * the pointer is taken relative to the box's centre and turned back through
 * the element's rotation, so a tilted wipe still follows the finger along
 * its own axis.
 */
function fractionAt(node: HTMLElement, clientX: number, clientY: number): number {
  const rect = node.getBoundingClientRect();
  const width = node.offsetWidth;
  if (width <= 0) return 0.5;
  const slide = node.offsetParent as HTMLElement | null;
  const scale = slide && slide.offsetWidth > 0
    ? slide.getBoundingClientRect().width / slide.offsetWidth
    : 1;
  const degrees = Number(/rotate\(([-\d.e]+)deg\)/.exec(node.style.transform)?.[1] ?? 0);
  const angle = (-degrees * Math.PI) / 180;
  const dx = clientX - (rect.left + rect.width / 2);
  const dy = clientY - (rect.top + rect.height / 2);
  const local = (dx * Math.cos(angle) - dy * Math.sin(angle)) / (scale || 1);
  return clampWipe(local / width + 0.5);
}

/**
 * Make every wipe divider under `root` draggable, for the presentation.
 * Returns the teardown. A drag never reaches the deck's click-to-advance.
 */
export function mountWipeDrag(root: HTMLElement, state = newComparisonState()): () => void {
  const teardowns = mountCheckerboards(root, state);
  for (const divider of root.querySelectorAll<HTMLElement>(`.element > .${DIVIDER_CLASS}`)) {
    const node = divider.parentElement!;
    const id = node.dataset.elementId!;
    const start = state.wipes.get(id) ?? Number.parseFloat(divider.style.left) / 100;
    const update = (at: number): void => {
      state.wipes.set(id, at);
      placeWipe(node, at);
    };
    if (node.dataset.wipeSlider === 'true') {
      const bar = createControls(node, 'wipe-slider-controls');
      const range = rangeControl(bar, 'Wipe', 'Wipe divider position', 0, 100,
        Math.round(start * 100));
      range.addEventListener('input', () => update(range.valueAsNumber / 100));
      teardowns.push(() => bar.remove());
    }
    placeWipe(node, start);
    divider.classList.add('wipe-live');
    let dragging: number | null = null;
    const onDown = (event: PointerEvent): void => {
      if (event.button !== 0) return;
      event.preventDefault();
      dragging = event.pointerId;
      divider.setPointerCapture?.(event.pointerId);
      divider.classList.add('dragging');
      update(fractionAt(node, event.clientX, event.clientY));
    };
    const onMove = (event: PointerEvent): void => {
      if (dragging !== event.pointerId) return;
      update(fractionAt(node, event.clientX, event.clientY));
    };
    const onUp = (event: PointerEvent): void => {
      if (dragging !== event.pointerId) return;
      dragging = null;
      divider.classList.remove('dragging');
      if (divider.hasPointerCapture?.(event.pointerId)) divider.releasePointerCapture(event.pointerId);
      suppressNextClick();
    };
    divider.addEventListener('pointerdown', onDown);
    divider.addEventListener('pointermove', onMove);
    divider.addEventListener('pointerup', onUp);
    divider.addEventListener('pointercancel', onUp);
    const release = isolatePointer(divider);
    teardowns.push(() => {
      divider.classList.remove('wipe-live', 'dragging');
      divider.removeEventListener('pointerdown', onDown);
      divider.removeEventListener('pointermove', onMove);
      divider.removeEventListener('pointerup', onUp);
      divider.removeEventListener('pointercancel', onUp);
      release();
    });
  }
  return () => {
    for (const off of teardowns) off();
  };
}
