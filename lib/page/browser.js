'use strict';
// Runs in the page of --html, for comfort only: the next note with a key, the function that is on the screen, a filter for the outline. page.css
// and the links do the rest, and nothing here writes HTML.
(() => {
  const get = id => document.getElementById(id);
  const main = get('code'), nav = document.querySelector('nav'), bar = document.querySelector('.bar'), where = get('where'), filter = get('filter');
  const notes = Array.from(document.querySelectorAll('.m'), line => Number(line.dataset.n));
  const links = Array.from(nav.querySelectorAll('li > a')), begins = links.map(a => Number(a.hash.slice(2)));
  document.documentElement.classList.add('js');

  /** Number of elements of a sorted list that are not greater than a value */
  const countUpTo = (list, value) => {
    let low = 0, high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle] <= value) low = middle + 1; else high = middle;
    }
    return low;
  };

  /** The line below the bar, 0 as long as the bar is not at the top of the window */
  const topLine = () => {
    const box = main.getBoundingClientRect(), { top, bottom } = bar.getBoundingClientRect(), y = bottom + 24;
    if (top > 0 || box.top > y) return 0;
    const element = document.elementFromPoint(box.left + box.width / 2, y), line = element && element.closest('[data-n]');
    return line ? Number(line.dataset.n) : 0;
  };

  /** Where somebody is who asks for the next note: at the last one, as long as it can be seen */
  const place = () => {
    const target = /^#L\d+$/.test(location.hash) && get(location.hash.slice(1));
    if (target) {
      const { top, bottom } = target.getBoundingClientRect();
      if (bottom > 0 && top < innerHeight) return Number(target.dataset.n);
    }
    return topLine();
  };

  const setText = (element, text) => { if (element.textContent !== text) element.textContent = text; };
  const showCount = () => {
    const nr = countUpTo(notes, place());
    if (!notes.length) return;
    const all = `${notes.length} ${notes.length === 1 ? 'line has a note' : 'lines have notes'}`;
    setText(get('count'), notes[nr - 1] === place() ? `Note ${nr} of ${notes.length}` : all);
  };

  const goTo = line => location.replace(`#L${line}`); // moves :target, and "back" still leaves the page
  const step = forward => {
    const at = place(), next = forward ? countUpTo(notes, at) : countUpTo(notes, at - 1) - 1;
    if (next >= 0 && next < notes.length) goTo(notes[next]);
    else setText(get('count'), forward ? 'No note below' : 'No note above');
  };

  let current = null;
  const follow = () => {
    const line = topLine();
    let link = links[countUpTo(begins, line) - 1] || null;
    while (link && Number(link.dataset.e) < line) {
      const around = link.parentElement.parentElement.closest('li');
      link = around && around.firstElementChild;
    }
    setText(where, line ? `line ${line}${link ? `, ${link.firstElementChild.textContent}` : ''}` : '');
    showCount();
    if (link === current) return;
    if (current) current.removeAttribute('aria-current');
    current = link;
    if (!link) return;
    link.setAttribute('aria-current', 'true');
    if (nav.matches(':hover, :focus-within')) return;
    const top = link.getBoundingClientRect().top - nav.getBoundingClientRect().top;
    if (top < 40 || top > nav.clientHeight - 40) nav.scrollTop += top - nav.clientHeight / 2;
  };
  let isWaiting = false;
  const soon = () => {
    if (isWaiting) return;
    isWaiting = true;
    requestAnimationFrame(() => { isWaiting = false; follow(); });
  };
  addEventListener('scroll', soon, { passive: true });
  addEventListener('hashchange', soon);

  if (notes.length) {
    for (const [id, forward] of [['prev', false], ['next', true]]) {
      get(id).hidden = false;
      get(id).addEventListener('click', () => step(forward));
    }
  }

  if (links.length) get('find').hidden = false;
  const applyFilter = () => {
    const wanted = filter.value.trim().toLowerCase(), list = nav.querySelector('ul'), parent = list.parentElement;
    let isAny = false;
    list.remove(); // browsers need seconds to hide thousands of items one by one
    for (const item of Array.from(list.querySelectorAll('li')).reverse()) { // those inside come first
      const isWanted = item.firstElementChild.textContent.toLowerCase().includes(wanted);
      item.hidden = !isWanted && !item.querySelector('li:not([hidden])');
      isAny = isAny || !item.hidden;
    }
    parent.append(list);
    get('none').hidden = isAny;
  };
  filter.addEventListener('input', applyFilter);

  addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target === filter) {
      if (event.key !== 'Escape') return;
      filter.value = '';
      applyFilter();
      filter.blur();
    } else if (event.key === 'n' || event.key === 'p') {
      step(event.key === 'n');
    } else if (event.key === '/' && links.length) {
      event.preventDefault();
      nav.firstElementChild.open = true;
      filter.focus();
    }
  });

  const isOnNumber = ({ target, offsetX }) => target.matches('[data-n]') && offsetX < parseFloat(getComputedStyle(target, '::before').width);
  let isNumberPressed = false; // somebody who selects a line from its end can let go of the button on the number
  document.addEventListener('mousedown', event => { isNumberPressed = isOnNumber(event); });
  document.addEventListener('click', event => {
    const strip = event.target.closest('.kind svg');
    if (strip) { // the place that is nearest to the pointer
      event.preventDefault();
      const { left, width } = strip.getBoundingClientRect(), total = main.lastElementChild.lastElementChild.dataset.n;
      const wanted = (event.clientX - left) / width * total;
      const lines = Array.from(strip.closest('.kind').querySelectorAll('li a'), a => Number(a.hash.slice(2)));
      goTo(lines.reduce((best, line) => (Math.abs(line - wanted) < Math.abs(best - wanted) ? line : best)));
    } else if (isNumberPressed && isOnNumber(event)) {
      goTo(event.target.dataset.n);
    }
  });

  // Not every browser leaves out what cannot be selected, and some put empty lines between elements. In Firefox a selection has a range for every
  // part between notes, and more when somebody holds the control key.
  main.addEventListener('copy', event => {
    const selection = getSelection(), ranges = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i));
    if (!ranges.every(range => main.contains(range.commonAncestorContainer))) return;
    const parts = ranges.map(range => range.cloneContents());
    for (const part of parts) for (const note of part.querySelectorAll('.n')) note.remove();
    const text = parts.map(part => part.textContent).join('');
    if (!text) return; // with only a cursor, the clipboard keeps what it has
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  });

  const closed = [];
  addEventListener('beforeprint', () => {
    for (const details of document.querySelectorAll('header details:not([open])')) {
      closed.push(details);
      details.open = true;
    }
  });
  addEventListener('afterprint', () => { while (closed.length) closed.pop().open = false; });

  const narrow = matchMedia('(max-width: 60rem)'); // there the outline stands in front of the source, and says that it can be opened
  if (narrow.matches) nav.firstElementChild.open = false;
  narrow.addEventListener('change', () => { if (!narrow.matches) nav.firstElementChild.open = true; });
  follow();
})();
