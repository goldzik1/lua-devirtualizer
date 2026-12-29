'use strict';
// Which assignments to a variable count at a place that reads it: in `url = url .. key` the right side reads what was assigned before.
const { eachExpr, eachBody, eachSub } = require('../dec/scope');

const LOOPS = new Set(['while', 'repeat', 'fornum', 'forin']);

class Flow {
  constructor(main) {
    this.places = new Map(); // statement or node of a variable -> { s, list, index, up, f }: its statement, where that stands, and its function
    this.jumping = new Set(); // functions with a goto: the order of their statements says little
    this.answers = new Map();
    this.main = main;
    this.block(main.body, null, main);
  }

  block(list, up, f) {
    list.forEach((s, index) => {
      const place = { s, list, index, up, f };
      this.places.set(s, place);
      if (s.t === 'goto') this.jumping.add(f);
      eachExpr(s, e => this.expr(e, place));
      eachBody(s, body => this.block(body, place, f));
    });
  }

  expr(e, place) {
    if (e.t === 'local_') this.places.set(e, place);
    else if (e.t === 'func') { this.places.set(e, place); this.block(e.body, null, e); }
    else eachSub(e, x => this.expr(x, place));
  }

  /** The statement and those around it, from the inside to the outside. */
  *around(node) { for (let place = this.places.get(node); place; place = place.up) yield place; }

  /** Does the script itself, not one of its functions, always come by this node before the position p? */
  isBefore(node, p) {
    const place = this.places.get(node);
    return Boolean(place) && !place.up && place.f === this.main && place.s.p < p;
  }

  /** The definitions of v that can count at a node which reads it; first: also the value that a parameter or loop begins with. */
  reaching(v, node, step) {
    const place = this.places.get(node), f = v.F.node;
    // a function inside reads the variable whenever it is called
    if (!place || place.f !== f || this.jumping.has(f) || v.defs.some(d => d.F !== v.F)) return { defs: v.defs, first: true };
    if (!this.answers.has(node)) this.answers.set(node, this.before(v, place, step));
    return this.answers.get(node);
  }

  before(v, place, step) {
    const positions = v.defs.map(d => new Map(Array.from(this.around(d.s), ({ list, index }) => [list, index])));
    step(positions.reduce((n, lists) => n + lists.size, 0));
    const found = new Set(), answer = first => ({ defs: v.defs.filter(d => found.has(d)), first });
    for (let at = place; at; at = at.up) {
      step(v.defs.length);
      const earlier = [];
      v.defs.forEach((d, k) => {
        const index = positions[k].get(at.list);
        if (index < at.index) earlier.push({ d, index });
        else if (index === at.index && LOOPS.has(at.s.t)) found.add(d); // from the last round
      });
      for (const { d, index } of earlier.sort((a, b) => b.index - a.index)) {
        found.add(d);
        if (d.s === at.list[index]) return answer(false); // it always runs, so nothing before it counts
      }
    }
    return answer(true);
  }
}

module.exports = { Flow };
