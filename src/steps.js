// Enhance only short, explicitly marked sequences. Leave the source list intact
// for printing, links, selection, and readers without JavaScript.
function mountCorpusSteps(root) {
  const cleanup = [];
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  for (const list of root.querySelectorAll('ol.corpus-steps')) {
    const items = Array.from(list.children);
    if (items.length < 2 || items.length > 6 || list.closest('.cs-player') ||
        items.some(item => !item.matches('li') || !item.querySelector(':scope > strong:first-child')?.textContent.trim())) continue;
    function element(tag, parent, className, text) {
      const node = document.createElement(tag);
      node.className = className;
      if (text) node.textContent = text;
      parent.append(node);
      return node;
    }
    function button(parent, text, action) {
      const node = element('button', parent, 'cs-button', text);
      node.type = 'button';
      node.onclick = action;
      return node;
    }

    let current = 0, timer, expanded = false;
    const box = document.createElement('div');
    box.className = 'cs-player';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', list.getAttribute('aria-label') || 'Walkthrough');
    list.before(box);
    const track = element('div', box, 'cs-track');
    track.style.setProperty('--cs-count', items.length);
    const steps = items.map((item, index) => {
      const node = button(track, item.querySelector('strong').textContent.trim(), () => go(index));
      node.setAttribute('aria-label', (index + 1) + '. ' + node.textContent);
      node.dataset.number = index + 1;
      return node;
    });
    const path = element('div', track, 'cs-line');
    element('span', path, 'cs-progress');
    box.append(list);
    const controls = element('div', box, 'cs-controls');
    const play = button(controls, 'Play', () => {
      if (timer) return stop();
      if (expanded || current === items.length - 1) go(0);
      play.textContent = 'Pause';
      timer = setInterval(() => {
        if (!box.isConnected || document.hidden) return stop();
        current++;
        render();
        if (current === items.length - 1) stop();
      }, 4500);
    });
    const previous = button(controls, 'Previous', () => go(current - 1));
    const next = button(controls, 'Next', () => go(current + 1));
    const status = element('span', controls, 'cs-status');
    status.setAttribute('role', 'status');
    const all = button(controls, 'Show all', () => {
      stop();
      expanded = !expanded;
      render();
    });

    function stop() {
      clearInterval(timer);
      timer = undefined;
      play.textContent = current === items.length - 1 ? 'Replay' : 'Play';
    }
    function go(index) {
      current = index;
      expanded = false;
      stop();
      render();
    }
    function render() {
      steps.forEach((step, i) => {
        step.setAttribute('aria-current', !expanded && current === i ? 'step' : 'false');
        step.classList.toggle('cs-done', expanded || i < current);
        items[i].classList.toggle('cs-away', !expanded && current !== i);
      });
      path.style.setProperty('--cs-end', (expanded ? 100 : current * 100 / (items.length - 1)) + '%');
      previous.disabled = expanded || current === 0;
      next.disabled = expanded || current === items.length - 1;
      all.textContent = expanded ? 'One step' : 'Show all';
      status.textContent = expanded ? 'All steps' : (current + 1) + ' / ' + items.length + ' · ' + steps[current].textContent;
    }
    function showTarget() {
      const target = list.querySelector(':target');
      const index = items.findIndex(item => item.contains(target));
      if (index >= 0) {
        go(index);
        target.scrollIntoView({ block: 'nearest' });
      }
    }
    function preferences() {
      stop();
      play.hidden = motion.matches;
    }
    preferences();
    render();
    showTarget();
    motion.addEventListener('change', preferences);
    window.addEventListener('hashchange', showTarget);
    document.addEventListener('visibilitychange', stop);
    cleanup.push(() => {
      stop();
      motion.removeEventListener('change', preferences);
      window.removeEventListener('hashchange', showTarget);
      document.removeEventListener('visibilitychange', stop);
      items.forEach(item => item.classList.remove('cs-away'));
      box.replaceWith(list);
    });
  }
  return () => cleanup.forEach(dispose => dispose());
}
