// PixPin-inspired crisp 20x20 vector icons (clear visual semantics, balanced stroke weight)
const svg = (paths: string, size = 20) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

export const ICONS = {
  // Annotation tools (20px)
  rect: svg(`<rect x="3.5" y="4.5" width="17" height="15" rx="2"/>`),
  ellipse: svg(`<ellipse cx="12" cy="12" rx="8.8" ry="6.8"/>`),
  arrow: svg(
    `<line x1="5" y1="19" x2="15.8" y2="8.2" stroke-width="2.1"/><polygon points="20 4 11.2 6.6 17.4 12.8" fill="currentColor" stroke="currentColor" stroke-width="1.2"/>`
  ),
  line: svg(
    `<line x1="5" y1="19" x2="19" y2="5" stroke-width="2.1"/><circle cx="5" cy="19" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="5" r="1.5" fill="currentColor" stroke="none"/>`
  ),
  pen: svg(
    `<path d="M16.8 3.6a2.2 2.2 0 0 1 3.1 3.1L8.2 18.4 4 20l1.6-4.2Z"/><line x1="14.2" y1="6.2" x2="17.3" y2="9.3"/>`
  ),
  highlighter: svg(
    `<path d="m14.8 4.2 5 5-8.4 8.4-5.2.6.6-5.2Z"/><line x1="4" y1="20.5" x2="20" y2="20.5" stroke-width="2.4"/>`
  ),
  text: svg(
    `<path d="M5 7V4.8h14V7"/><line x1="12" y1="4.8" x2="12" y2="19.5" stroke-width="2.1"/><line x1="8.5" y1="19.5" x2="15.5" y2="19.5"/>`
  ),
  step: svg(
    `<circle cx="12" cy="12" r="9"/><path d="M10.2 9.4 12.3 7.8v8.4" stroke-width="2.1"/><line x1="9.8" y1="16.2" x2="14.6" y2="16.2" stroke-width="2"/>`
  ),
  // PixPin-style checkerboard pixel mosaic
  mosaic: svg(
    `<rect x="3.5" y="3.5" width="17" height="17" rx="2"/><rect x="5" y="5" width="4.6" height="4.6" fill="currentColor" stroke="none"/><rect x="14.4" y="5" width="4.6" height="4.6" fill="currentColor" stroke="none"/><rect x="9.7" y="9.7" width="4.6" height="4.6" fill="currentColor" stroke="none"/><rect x="5" y="14.4" width="4.6" height="4.6" fill="currentColor" stroke="none"/><rect x="14.4" y="14.4" width="4.6" height="4.6" fill="currentColor" stroke="none"/>`
  ),
  // Gaussian blur (frosted / halftone soft dots — clearly distinct from mosaic)
  blur: svg(
    `<rect x="3.5" y="3.5" width="17" height="17" rx="3" stroke-dasharray="3.2 2.2"/><circle cx="8.5" cy="8.5" r="1.7" fill="currentColor" stroke="none"/><circle cx="15.5" cy="8.5" r="1.2" fill="currentColor" stroke="none" opacity="0.65"/><circle cx="12" cy="12" r="2.1" fill="currentColor" stroke="none"/><circle cx="8.5" cy="15.5" r="1.2" fill="currentColor" stroke="none" opacity="0.65"/><circle cx="15.5" cy="15.5" r="1.7" fill="currentColor" stroke="none"/>`
  ),

  // History (20px)
  undo: svg(`<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>`),
  redo: svg(`<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>`),

  // PixPin advanced actions (20px)
  // 45° tilted pushpin (图钉)
  pin: svg(
    `<path d="m14.8 3.8 5.4 5.4-1.5 1.5-1.4-.5-3.4 3.4.5 2.4-1.4 1.4-3.7-3.7-4.8 4.8-1-1 4.8-4.8-3.7-3.7 1.4-1.4 2.4.5 3.4-3.4-.5-1.4Z"/>`
  ),
  // OCR viewfinder + crisp T + scan line
  ocr: svg(
    `<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8"/><path d="M20 8V5.5A1.5 1.5 0 0 0 18.5 4H16"/><path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20H8"/><path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16"/><path d="M8.5 8.2h7"/><line x1="12" y1="8.2" x2="12" y2="16.2"/><line x1="6.5" y1="12.5" x2="17.5" y2="12.5" stroke-width="1.4" opacity="0.65"/>`
  ),
  // Long scroll screenshot (tall frame + double downward scroll chevrons)
  long: svg(
    `<path d="M6 12.5V5.5A2 2 0 0 1 8 3.5h8a2 2 0 0 1 2 2v7"/><path d="m8.5 12 3.5 3.5 3.5-3.5"/><path d="m8.5 16.8 3.5 3.5 3.5-3.5"/>`
  ),
  // Screen recording (classic video camera + REC dot)
  gif: svg(
    `<rect x="2.8" y="6" width="13.2" height="12" rx="2.4"/><path d="m16 10.2 5.2-2.8v9.2L16 13.8Z"/><circle cx="7.4" cy="12" r="2.1" fill="currentColor" stroke="none"/>`
  ),

  // Export & finish (20px)
  // Copy as image file (stacked sheets with folded corner)
  copyFile: svg(
    `<path d="M15 3H8a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V7Z"/><polyline points="15 3 15 7 19 7"/><path d="M15 21H6a2 2 0 0 1-2-2V8"/>`
  ),
  save: svg(
    `<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 14 8"/>`
  ),
  quickSave: svg(
    `<path d="M12 3.5v11.5"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M4.5 16.5v2a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-2"/>`
  ),
  trash: svg(
    `<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>`,
    17
  ),
  cancel: svg(`<line x1="18" y1="6" x2="6" y2="18" stroke-width="2.1"/><line x1="6" y1="6" x2="18" y2="18" stroke-width="2.1"/>`),
  confirm: svg(`<polyline points="20 6 9 17 4 12" stroke-width="2.3"/>`),
  copy: svg(`<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`),

  // Hub icons (20px)
  hubCapture: svg(`<path d="M6 3v12a3 3 0 0 0 3 3h12"/><path d="M18 21V9a3 3 0 0 0-3-3H3"/>`),
  hubPin: svg(
    `<path d="m14.8 3.8 5.4 5.4-1.5 1.5-1.4-.5-3.4 3.4.5 2.4-1.4 1.4-3.7-3.7-4.8 4.8-1-1 4.8-4.8-3.7-3.7 1.4-1.4 2.4.5 3.4-3.4-.5-1.4Z"/>`
  ),
  hubOcr: svg(
    `<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8"/><path d="M20 8V5.5A1.5 1.5 0 0 0 18.5 4H16"/><path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20H8"/><path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16"/><path d="M8.5 8.2h7"/><line x1="12" y1="8.2" x2="12" y2="16.2"/>`
  ),
  hubLong: svg(
    `<path d="M6 12.5V5.5A2 2 0 0 1 8 3.5h8a2 2 0 0 1 2 2v7"/><path d="m8.5 12 3.5 3.5 3.5-3.5"/><path d="m8.5 16.8 3.5 3.5 3.5-3.5"/>`
  ),
  hubGif: svg(
    `<rect x="2.8" y="6" width="13.2" height="12" rx="2.4"/><path d="m16 10.2 5.2-2.8v9.2L16 13.8Z"/><circle cx="7.4" cy="12" r="2.1" fill="currentColor" stroke="none"/>`
  ),
  hubSettings: svg(
    `<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l-.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>`
  ),
};
