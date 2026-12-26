// Crows Haven card animations (owner request 2026-12-05): a played card flies into the middle from your hand or from the
// player's seat, and a won trick slides over to the winner and fades. Uses the browser's built-in Web Animations API
// (element.animate) on the separate `translate` / `scale` properties, so the cards' own resting positions are untouched
// and nothing waits on the animation: the game runs at the same speed with or without it. Off with "reduce motion".
import { useLayoutEffect, useRef } from 'react';
import type { Card } from '../../shared/crows/engine';

type Play = { seat: number; card: Card };
const idOf = (c: Card) => `${c.s}${c.r}`;
const centre = (el: Element): [number, number] => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };

/** Turn a distance measured on the screen into the table's own units. The table is scaled to fit the window and, on an
 *  upright phone, turned sideways — so three tiny markers inside the trick area show how its x and y run on screen. */
function screenToLocal(box: HTMLElement, dx: number, dy: number): [number, number] {
  const mk = (l: number, t: number) => {
    const s = document.createElement('span');
    s.style.cssText = `position:absolute;left:${l}px;top:${t}px;width:0;height:0`;
    box.appendChild(s);
    return s;
  };
  const p = [mk(0, 0), mk(100, 0), mk(0, 100)];
  const [o, x, y] = p.map((s) => { const r = s.getBoundingClientRect(); return [r.left, r.top]; });
  p.forEach((s) => s.remove());
  const ex = [(x[0] - o[0]) / 100, (x[1] - o[1]) / 100], ey = [(y[0] - o[0]) / 100, (y[1] - o[1]) / 100];
  const det = ex[0] * ey[1] - ex[1] * ey[0];
  if (!det) return [0, 0];
  return [(dx * ey[1] - dy * ey[0]) / det, (ex[0] * dy - ex[1] * dx) / det];
}

export function useCardFlight(trick: Play[], round: number, winner: number | null, pos: (seat: number) => string) {
  const trickRef = useRef<HTMLDivElement>(null);
  const fromHand = useRef(new Map<string, { x: number; y: number; at: number }>());
  const seen = useRef(trick.length);
  const on = typeof window !== 'undefined' && typeof Element.prototype.animate === 'function'
    && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches && !document.body.classList.contains('crows-lite');

  const seatCentre = (seat: number) => {
    const el = document.querySelector(`.crows-screen .seat-${pos(seat)} .seat-av`);
    return el ? centre(el) : null;
  };

  /** Call just before playing a card from your hand: remembers where it was on screen. */
  const launchFromHand = (c: Card) => {
    const el = document.querySelector(`.crows-screen .fan [data-card="${idOf(c)}"]`);
    if (!el) return;
    const [x, y] = centre(el);
    fromHand.current.set(idOf(c), { x, y, at: Date.now() });
  };

  // a new card in the middle: fly it in
  useLayoutEffect(() => {
    const box = trickRef.current;
    const fresh = trick.length > seen.current ? trick.slice(seen.current) : [];
    seen.current = trick.length;
    if (!on || !box || !fresh.length) return;
    for (const play of fresh) {
      const el = box.querySelector<HTMLElement>(`[data-card="${idOf(play.card)}"]`);
      if (!el) continue;
      const hand = fromHand.current.get(idOf(play.card));
      fromHand.current.delete(idOf(play.card));
      const start = hand && Date.now() - hand.at < 6000 ? [hand.x, hand.y] : seatCentre(play.seat);
      if (!start) continue;
      const [ex, ey] = centre(el);
      const [lx, ly] = screenToLocal(box, start[0] - ex, start[1] - ey);
      el.animate(
        [
          { translate: `${lx}px ${ly}px`, scale: hand ? '1' : '.55', opacity: hand ? 1 : 0.35 },
          { translate: '0px 0px', scale: '1', opacity: 1 },
        ],
        { duration: hand ? 300 : 380, easing: 'cubic-bezier(.2,.75,.3,1)' },
      );
    }
  }, [trick.length, round]); // eslint-disable-line react-hooks/exhaustive-deps

  // the trick is won: after a moment to see it, slide the cards to the winner
  useLayoutEffect(() => {
    if (!on || winner === null) return;
    const t = window.setTimeout(() => {
      const box = trickRef.current, to = seatCentre(winner);
      if (!box || !to) return;
      box.querySelectorAll<HTMLElement>('.tcard').forEach((el, i) => {
        const [cx, cy] = centre(el);
        const [lx, ly] = screenToLocal(box, to[0] - cx, to[1] - cy);
        el.animate(
          [{ translate: '0px 0px', scale: '1', opacity: 1 }, { translate: `${lx}px ${ly}px`, scale: '.4', opacity: 0 }],
          { duration: 420, delay: i * 35, easing: 'cubic-bezier(.5,0,.75,.4)', fill: 'forwards' },
        );
      });
    }, 560);
    return () => window.clearTimeout(t);
  }, [winner, round]); // eslint-disable-line react-hooks/exhaustive-deps

  return { trickRef, launchFromHand, on };
}
