import rough from './vendor/rough.esm.js';

const NS = 'http://www.w3.org/2000/svg';
const SURFACES = '.auth-card,.sidebar,.hero,.season-card,.voice-settings,.practice-selector,.voice-card,.part-card,.studio,.report-section,.score-card,.preview-feedback,.continuation-choice,.history-overview,.history-answers,.history-recordings,.history-card,.bank-page,.bank-topic,.bank-selection,.primary,.secondary,.record-actions>.text-button,.question-footer>.text-button,.badge,.voice-free,.preview-state,.audio-player,.audio-toggle,.mic-orbit,.preview-total,.overall-score,.brand-mark,.nav-item.active,.exam-path,.exam-path li,.mock-toolbar,dialog,.assessment-error';

// Frame artwork never receives input or changes a control's semantics.
export function initSketch(root = document) {
  const frames = new Map(); let seed = 7, queued = false;
  function draw(element, state) {
    if (!element.isConnected || !element.matches(SURFACES)) { resize.unobserve(element); state.svg?.remove(); element.classList.remove('sketch-surface'); frames.delete(element); return; }
    const width = element.clientWidth, height = element.clientHeight;
    if (width < 8 || height < 8) return;
    const selected = element.matches('.selected,.active,.primary,.current');
    const circle = element.matches('.mic-orbit,.preview-total,.overall-score');
    const signature = `${width}/${height}/${selected}/${circle}`;
    if (state.signature === signature && state.svg?.isConnected) return;
    state.signature = signature;
    const svg = document.createElementNS(NS, 'svg');
    svg.classList.add('sketch-frame'); svg.setAttribute('data-sketch-overlay', '');
    svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    // Fill the padding box without letterboxing long, shallow controls.
    svg.setAttribute('preserveAspectRatio', 'none');
    const painter = rough.svg(svg);
    const options = { seed: state.seed, stroke: '#4b2f24', strokeWidth: selected ? 1.65 : 1.2, roughness: selected ? 1.35 : 1.05, bowing: .8, disableMultiStroke: false };
    if (element.matches('.primary,.badge,.voice-free,.preview-state,.nav-item.active')) Object.assign(options, { fill: '#d993a6', fillStyle: 'hachure', hachureGap: 10, fillWeight: .38 });
    const radius = Math.min(9, width / 5, height / 5), x = width - 3, y = height - 3;
    const outline = `M${radius + 3} 3 H${x - radius} Q${x} 3 ${x} ${radius + 3} V${y - radius} Q${x} ${y} ${x - radius} ${y} H${radius + 3} Q3 ${y} 3 ${y - radius} V${radius + 3} Q3 3 ${radius + 3} 3 Z`;
    svg.appendChild(circle ? painter.ellipse(width / 2, height / 2, width - 7, height - 7, options) : painter.path(outline, options));
    // A closed details element only renders its summary subtree.
    const host = element.matches('details') ? element.querySelector(':scope > summary') : element;
    state.svg?.remove(); (host || element).append(svg); state.svg = svg;
  }
  const resize = new ResizeObserver(entries => { for (const entry of entries) { const state = frames.get(entry.target); if (state) draw(entry.target, state); } });
  function scan() {
    queued = false;
    for (const element of root.querySelectorAll(SURFACES)) {
      if (!frames.has(element)) {
        const state = { seed: ++seed, signature: '', svg: null }; frames.set(element, state);
        if (getComputedStyle(element).position === 'static') element.style.position = 'relative';
        element.classList.add('sketch-surface'); resize.observe(element);
      }
    }
    for (const [element, state] of frames) draw(element, state);
  }
  function schedule() { if (!queued) { queued = true; requestAnimationFrame(scan); } }
  const observer = new MutationObserver(records => {
    if (records.some(record => {
      if (record.type === 'attributes') return !record.target.closest('[data-sketch-overlay]');
      const nodes = [...record.addedNodes, ...record.removedNodes];
      return nodes.some(node => node.nodeType !== 1 || !node.matches('[data-sketch-overlay]')) && !record.target.closest('[data-sketch-overlay]');
    })) schedule();
  });
  observer.observe(root.documentElement || root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'open'] });
  root.fonts?.ready.then(schedule); scan();
  return () => { observer.disconnect(); resize.disconnect(); for (const [element, state] of frames) { state.svg?.remove(); element.classList.remove('sketch-surface'); } frames.clear(); };
}
