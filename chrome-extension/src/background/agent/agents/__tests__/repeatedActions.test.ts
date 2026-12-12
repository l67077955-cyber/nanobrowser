import { describe, it, expect } from 'vitest';
import { RepeatedActionTracker, withoutTicking } from '../navigator';

const click = (intent: string) => [{ click_element: { intent, index: 1 } }];

describe('RepeatedActionTracker', () => {
  it('keeps changing quantities, page numbers and dates distinct', () => {
    const tracker = new RepeatedActionTracker();
    for (let quantity = 1; quantity <= 8; quantity++) {
      expect(tracker.record(click('add'), withoutTicking(`Quantity ${quantity}`))).toBeNull();
    }
    expect(withoutTicking('Page 2, 2026-12-12')).toBe('Page 2, 2026-12-12');
    expect(tracker.count(click('add'), 'Quantity 1')).toBe(0);
  });

  it('warns on the second identical action on an unchanged page, however the intent is worded', () => {
    const tracker = new RepeatedActionTracker();
    expect(tracker.record(click('Focus the search box'), 'page A')).toBeNull();
    expect(tracker.record(click('Click search'), 'page A')).toContain('2 times');
    expect(tracker.record(click('Open the search box'), 'page A')).toContain('3 times');
  });

  it('counts a page that flips between two states', () => {
    const tracker = new RepeatedActionTracker();
    const notes = ['open', 'closed', 'open'].map(page => tracker.record(click('toggle'), page));
    expect(notes.slice(0, 2)).toEqual([null, null]);
    expect(notes[2]).not.toBeNull();
  });

  it('stays quiet when the page changes between identical actions', () => {
    const tracker = new RepeatedActionTracker();
    const scroll = [{ scroll_to_bottom: {} }];
    for (const page of ['y=0', 'y=600', 'y=1200', 'y=1800']) expect(tracker.record(scroll, page)).toBeNull();
  });

  it('does not tell an element marked new apart from the same element unmarked', () => {
    const tracker = new RepeatedActionTracker();
    const notes = ['*[39]<div>Display Mode', '[39]<div>Display Mode'].map(page =>
      tracker.record(click('toggle'), page),
    );
    expect(notes[1]).toContain('2 times');
  });

  it('counts without recording', () => {
    const tracker = new RepeatedActionTracker();
    tracker.record(click('a'), 'page A');
    tracker.record(click('b'), 'page A');
    expect(tracker.count(click('c'), 'page A')).toBe(2);
    expect(tracker.count(click('c'), 'page A')).toBe(2);
    expect(tracker.count(click('c'), 'page B')).toBe(0);
  });

  it('starts over after a reset', () => {
    const tracker = new RepeatedActionTracker();
    tracker.record(click('a'), 'page A');
    tracker.record(click('a'), 'page A');
    tracker.reset();
    expect(tracker.record(click('a'), 'page A')).toBeNull();
  });

  it('takes a page with a countdown ticking for the same page', () => {
    const tracker = new RepeatedActionTracker();
    const type = [{ input_text: { index: 8, text: 'V2xjMTEdkBXs' } }];
    const notes = ['56s', '52s'].map(left =>
      tracker.record(type, withoutTicking(`[8]<input>V2xj\n[10]<input value="Resend in ${left}">`)),
    );
    expect(notes[1]).toContain('2 times');
    expect(withoutTicking('[10]<b>12 left')).toBe('[10]<b># left');
  });

  it('leaves solve_captcha to its own limit and resets after ask_user', () => {
    const tracker = new RepeatedActionTracker();
    const solve = [{ solve_captcha: { index: 13 } }];
    expect(tracker.record(solve, 'login')).toBeNull();
    expect(tracker.record(solve, 'login')).toBeNull();
    expect(tracker.count(solve, 'login')).toBe(0);

    tracker.record(click('retry'), 'error');
    expect(tracker.count(click('retry'), 'error')).toBe(1);
    expect(tracker.record([{ ask_user: { question: 'Captcha?' } }], 'login')).toBeNull();
    expect(tracker.count(click('retry'), 'error')).toBe(0);
  });
});
