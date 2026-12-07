// KaTeX 的斜体和零宽公式可以伸出自己的排版框。只有整个公式宽于可用栏宽时才裁剪并滚动。
(() => {
  const observer = new ResizeObserver(entries => {
    // 同一批回调里按元素去重并严格分两趟（先集中读取几何尺寸，再统一写 class），
    // 消除逐项读写交替触发的 N 次强制同步回流。
    const wrappers = new Set();
    for (let i = 0; i < entries.length; i += 1) {
      const wrapper = entries[i].target.closest('inline-math');
      if (wrapper && wrapper.firstElementChild) wrappers.add(wrapper);
    }
    if (!wrappers.size) return;
    const updates = [];
    for (const wrapper of wrappers) {
      const content = wrapper.firstElementChild;
      if (!content) continue;
      const wide = content.getBoundingClientRect().width > wrapper.getBoundingClientRect().width + 0.5;
      updates.push(wrapper, wide);
    }
    for (let i = 0; i < updates.length; i += 2) {
      updates[i].classList.toggle('is-wide', updates[i + 1]);
    }
  });

  customElements.define('inline-math', class extends HTMLElement {
    connectedCallback() {
      observer.observe(this);
      if (this.firstElementChild) observer.observe(this.firstElementChild);
    }
    disconnectedCallback() {
      observer.unobserve(this);
      if (this.firstElementChild) observer.unobserve(this.firstElementChild);
    }
  });
})();
