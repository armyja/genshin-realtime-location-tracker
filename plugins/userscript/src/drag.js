/** 面板拖动
 */
export function drag(ctx) {
  const { panel } = ctx;


  // 拖动
  (function drag() {
    const head = panel.querySelector('.h');
    let on = false, sx = 0, sy = 0, ox = 0, oy = 0;
    head.addEventListener('mousedown', (e) => {
      on = true; sx = e.clientX; sy = e.clientY;
      const r = panel.getBoundingClientRect(); ox = r.left; oy = r.top;
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!on) return;
      panel.style.left = (ox + e.clientX - sx) + 'px';
      panel.style.top = (oy + e.clientY - sy) + 'px';
      panel.style.right = 'auto';
    });
    window.addEventListener('mouseup', () => { on = false; });
  })();
}
