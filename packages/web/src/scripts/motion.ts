// Page-wide scroll motion (GSAP + ScrollTrigger), in the soft style of gopaddi.com: things play
// once as they come into view — short rises, headings that un-blur word by word, cards that
// rise in a row, big panels that open from a rounded clip. Without JS (or with reduced motion)
// the CSS in motion.css takes over.
import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';

gsap.registerPlugin(ScrollTrigger);

type From = gsap.TweenVars;

const EASE = 'expo.out';
const DURATION = 1.1;
const STEP = 0.09; // delay per --i step

// Where each [data-reveal] variant starts from.
const FROM: Record<string, From> = {
  up: { y: 32 },
  left: { x: -40 },
  right: { x: 40 },
  zoom: { y: 24, scale: 0.98 }, // big panels; also open upwards from a clip (below)
  rise: { y: 40, scale: 0.98 }, // "Get the app" stage; also clipped
  lid: { y: 24 }, // ProductShowcase browser window
  phone3d: { y: 120, scale: 0.94 }, // ProductShowcase phone
};
const CLIPPED = new Set(['zoom', 'rise']);

// Cards inside a revealed block: they rise in one after another.
const CARD_GROUPS = [
  '.ps-grid > div',
  '.quotes .quote',
  '#sell .grid .cell',
  '#faq details',
];

const radiusOf = (el: HTMLElement) => {
  const cs = getComputedStyle(el);
  return `${cs.borderTopLeftRadius} ${cs.borderTopRightRadius} ${cs.borderBottomRightRadius} ${cs.borderBottomLeftRadius}`;
};

// Wrap every word of a heading in an inline-block span (keeps <br> and coloured spans).
function splitWords(heading: HTMLElement) {
  const words: HTMLElement[] = [];
  const walk = (node: Node) => {
    Array.from(node.childNodes).forEach(n => {
      if (n.nodeType === Node.TEXT_NODE) {
        const frag = document.createDocumentFragment();
        (n.textContent ?? '').split(/(\s+)/).forEach(part => {
          if (!part) return;
          if (/^\s+$/.test(part)) return frag.append(part);
          const w = document.createElement('span');
          w.style.display = 'inline-block';
          w.textContent = part;
          words.push(w);
          frag.append(w);
        });
        n.replaceWith(frag);
      } else if (n instanceof HTMLElement && n.tagName !== 'BR') {
        walk(n);
      }
    });
  };
  walk(heading);
  return words;
}

const blurIn = (words: HTMLElement[], vars: gsap.TweenVars = {}) =>
  gsap.fromTo(
    words,
    { opacity: 0, y: 12, filter: 'blur(10px)' },
    {
      opacity: 1,
      y: 0,
      filter: 'blur(0px)',
      duration: 0.9,
      ease: 'power3.out',
      stagger: 0.045,
      clearProps: 'filter,transform',
      ...vars,
    }
  );

const cardsIn = (cards: Element[], delay = 0.1) =>
  gsap.fromTo(
    cards,
    { opacity: 0, y: 18, scale: 0.96 },
    {
      opacity: 1,
      y: 0,
      scale: 1,
      duration: 0.8,
      ease: EASE,
      stagger: 0.07,
      delay,
      clearProps: 'opacity,transform',
    }
  );

export function startMotion() {
  const reveals = gsap.utils.toArray<HTMLElement>('[data-reveal]');
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    reveals.forEach(el => el.classList.add('in'));
    return;
  }

  // Hand the reveals over from CSS to GSAP in this same task, so nothing flashes.
  document.documentElement.classList.add('gsap');

  // The two pinned sections set their own heights first, so every trigger below measures
  // the page as it really is.
  startRail();
  startLiveStory();

  // ---------- Blocks: play once as they come into view ----------
  reveals.forEach(el => {
    const variant = el.dataset.reveal || 'up';
    const i = Number(getComputedStyle(el).getPropertyValue('--i')) || 0;
    const from: From = { opacity: 0, ...(FROM[variant] ?? FROM.up) };
    const to: From = {
      opacity: 1,
      x: 0,
      y: 0,
      scale: 1,
      duration: DURATION,
      ease: EASE,
      delay: i * STEP,
    };
    if (CLIPPED.has(variant)) {
      const r = radiusOf(el);
      from.clipPath = `inset(100% 0% 0% 0% round ${r})`;
      to.clipPath = `inset(0% 0% 0% 0% round ${r})`;
      to.clearProps = 'clipPath';
    }
    gsap.fromTo(el, from, {
      ...to,
      scrollTrigger: {
        trigger: el,
        start: 'top 90%',
        once: true,
        onEnter: () => el.classList.add('in'),
      },
    });
  });

  // ---------- Section headings: words un-blur one after another ----------
  gsap.utils
    .toArray<HTMLElement>('main section h2:not(.overline)')
    .forEach(h2 => {
      const words = splitWords(h2);
      gsap.set(words, { opacity: 0 });
      ScrollTrigger.create({
        trigger: h2,
        start: 'top 90%',
        once: true,
        onEnter: () => blurIn(words, { delay: 0.1 }),
      });
    });

  // ---------- Cards rise in a row ----------
  CARD_GROUPS.forEach(sel => {
    const cards = gsap.utils.toArray<HTMLElement>(sel);
    if (!cards.length) return;
    gsap.set(cards, { opacity: 0 });
    ScrollTrigger.batch(cards, {
      start: 'top 92%',
      once: true,
      onEnter: batch => cardsIn(batch, 0.15),
    });
  });

  // Live auctions: the cards showing now (others are hidden until you switch category).
  const laPanel = document.querySelector<HTMLElement>('.la-panel');
  if (laPanel) {
    const shown = () =>
      Array.from(
        laPanel.querySelectorAll<HTMLElement>(
          '.la-results article:not([hidden])'
        )
      );
    gsap.set(shown(), { opacity: 0 });
    ScrollTrigger.create({
      trigger: laPanel,
      start: 'top 85%',
      once: true,
      onEnter: () => cardsIn(shown(), 0.35),
    });
  }

  // ---------- Hero ----------
  const h1 = document.querySelector<HTMLElement>('header h1');
  if (h1) {
    h1.classList.remove('gb-rise');
    blurIn(splitWords(h1), { delay: 0.1, stagger: 0.06, duration: 1 });
  }

  const heroCard = document.querySelector<HTMLElement>('[data-hero-auction]');
  if (heroCard) {
    const photo = heroCard.querySelector('img');
    const layers = heroCard.querySelectorAll<HTMLElement>(':scope > div');

    // The photo opens from a rounded clip as the page loads.
    if (photo) {
      const r = radiusOf(heroCard);
      gsap.fromTo(
        heroCard,
        { clipPath: `inset(6% 6% 6% 6% round ${r})` },
        {
          clipPath: `inset(0% 0% 0% 0% round ${r})`,
          duration: 1.4,
          ease: EASE,
          delay: 0.15,
          clearProps: 'clipPath',
        }
      );
    }

    // Hand the transform over from the CSS load-in once it finishes.
    heroCard.addEventListener(
      'animationend',
      () => {
        heroCard.classList.remove('gb-float-in');
        gsap.set(heroCard, { transformPerspective: 1200 });
        // Pointer tilt: the photo and the floating cards sit at different depths.
        const rx = gsap.quickTo(heroCard, 'rotationX', {
          duration: 0.6,
          ease: 'power3.out',
        });
        const ry = gsap.quickTo(heroCard, 'rotationY', {
          duration: 0.6,
          ease: 'power3.out',
        });
        const moves = Array.from(layers).map(l => ({
          x: gsap.quickTo(l, 'x', { duration: 0.6, ease: 'power3.out' }),
          y: gsap.quickTo(l, 'y', { duration: 0.6, ease: 'power3.out' }),
        }));
        const move = (px: number, py: number) => {
          rx(-py * 6);
          ry(px * 8);
          moves.forEach(m => {
            m.x(px * 14);
            m.y(py * 10);
          });
        };
        if (window.matchMedia('(pointer: fine)').matches) {
          heroCard.addEventListener('pointermove', e => {
            const r = heroCard.getBoundingClientRect();
            move(
              (e.clientX - r.left) / r.width - 0.5,
              (e.clientY - r.top) / r.height - 0.5
            );
          });
          heroCard.addEventListener('pointerleave', () => move(0, 0));
        }
      },
      { once: true }
    );

    // Scroll away: the photo zooms and drifts, the cards lift off it.
    const tl = gsap.timeline({
      scrollTrigger: {
        trigger: heroCard,
        start: 'top top+=80',
        end: 'bottom top',
        scrub: 0.6,
      },
    });
    if (photo) tl.to(photo, { scale: 1.15, yPercent: 8, ease: 'none' }, 0);
    layers.forEach((l, i) =>
      tl.to(l, { yPercent: i === 0 ? -40 : -25, ease: 'none' }, 0)
    );
  }

  // ---------- Guarantees: icons bob gently ----------
  gsap.utils
    .toArray<HTMLElement>('section[aria-label="Guarantees"] img')
    .forEach((img, i) => {
      gsap.to(img, {
        y: -6,
        rotation: i % 2 ? 4 : -4,
        duration: 2.2,
        ease: 'sine.inOut',
        yoyo: true,
        repeat: -1,
        delay: i * 0.3,
      });
    });

  // ---------- How it works: 3D icons turn round into place ----------
  gsap.utils.toArray<HTMLElement>('#how img').forEach(img => {
    gsap.fromTo(
      img,
      { rotationY: -180, scale: 0.5, opacity: 0, transformPerspective: 500 },
      {
        rotationY: 0,
        scale: 1,
        opacity: 1,
        duration: 1.2,
        ease: 'back.out(1.4)',
        delay: 0.2,
        scrollTrigger: { trigger: img, start: 'top 90%', once: true },
      }
    );
  });

  // ---------- Product phone: app cards burst out of it, then float ----------
  const phoneWrap = document.querySelector<HTMLElement>('.ps-phone-wrap');
  const pops = gsap.utils.toArray<HTMLElement>('.ps-pops [data-pop]');
  if (phoneWrap && pops.length) {
    gsap.set(pops, { opacity: 0 });
    ScrollTrigger.create({
      trigger: phoneWrap,
      start: 'top 75%',
      once: true,
      onEnter: () => {
        const pr = phoneWrap.getBoundingClientRect();
        const cx = pr.left + pr.width / 2;
        const cy = pr.top + Math.min(pr.height, 460) / 2;
        pops.forEach((pop, k) => {
          if (getComputedStyle(pop).display === 'none') return;
          const r = pop.getBoundingClientRect();
          gsap.fromTo(
            pop,
            {
              opacity: 0,
              scale: 0.4,
              x: cx - (r.left + r.width / 2),
              y: cy - (r.top + r.height / 2),
            },
            {
              opacity: 1,
              scale: 1,
              x: 0,
              y: 0,
              duration: 1,
              ease: 'back.out(1.4)',
              delay: 0.55 + k * 0.12,
              onComplete: () => {
                gsap.to(pop, {
                  y: k % 2 ? 5 : -5,
                  duration: 2.4 + k * 0.3,
                  ease: 'sine.inOut',
                  yoyo: true,
                  repeat: -1,
                });
              },
            }
          );
        });
      },
    });
  }

  // ---------- App screenshots: rise in, then float ----------
  const float = (el: Element, y: number, delay: number) =>
    gsap.to(el, {
      y,
      duration: 3,
      ease: 'sine.inOut',
      yoyo: true,
      repeat: -1,
      delay,
    });

  const psPhone = document.querySelector('.ps-phone-wrap .app-screen');
  if (psPhone) float(psPhone, -8, 1.6);

  const back = document.querySelector<HTMLElement>('.get-app .stage .back');
  const front = document.querySelector<HTMLElement>('.get-app .stage .front');
  if (back && front) {
    // On phones the back one is hidden; the front one then stands straight in the middle.
    const alone = getComputedStyle(back).display === 'none';
    const st = { trigger: '.get-app .stage', start: 'top 85%', once: true };
    gsap.fromTo(
      back,
      { y: 90, rotation: 0, opacity: 0 },
      {
        y: 0,
        rotation: -4,
        opacity: 1,
        duration: 1.3,
        ease: EASE,
        delay: 0.25,
        scrollTrigger: st,
        onComplete: () => float(back, -6, 0),
      }
    );
    gsap.fromTo(
      front,
      { y: 130, rotation: 0, opacity: 0 },
      {
        y: 0,
        rotation: alone ? 0 : 3,
        opacity: 1,
        duration: 1.3,
        ease: EASE,
        delay: 0.4,
        scrollTrigger: st,
        onComplete: () => float(front, -10, 0.4),
      }
    );
  }

  // Fonts and images change heights; re-measure once everything is in.
  window.addEventListener('load', () => ScrollTrigger.refresh());
}

// ---------- "Why bid here": the section pins and the card row slides sideways ----------
function startRail() {
  const rail = document.querySelector<HTMLElement>('[data-rail]');
  const track = rail?.querySelector<HTMLElement>('[data-rail-track]');
  if (!rail || !track) return;

  // Below 1100px the row doesn't fit: the section pins and the row slides sideways as you
  // scroll. Desktop shows all the cards in a grid instead, so none are ever cut off.
  gsap.matchMedia().add('(max-width: 1099px)', () => {
    rail.classList.add('is-pinned');
    const distance = () =>
      Math.max(0, track.scrollWidth - document.documentElement.clientWidth);
    const size = () => {
      rail.style.height = `${window.innerHeight + distance()}px`;
    };
    size();
    ScrollTrigger.addEventListener('refreshInit', size);
    gsap.to(track, {
      x: () => -distance(),
      ease: 'none',
      scrollTrigger: {
        trigger: rail,
        start: 'top top',
        end: 'bottom bottom',
        scrub: 0.6,
        invalidateOnRefresh: true,
      },
    });
    return () => {
      rail.classList.remove('is-pinned');
      rail.style.height = '';
      ScrollTrigger.removeEventListener('refreshInit', size);
    };
  });

  // Cards un-blur into place a row at a time; each picture opens upwards; the shapes drift.
  const cards = gsap.utils.toArray<HTMLElement>('.bn-card', rail);
  gsap.set(cards, { opacity: 0 });
  gsap.set(gsap.utils.toArray('.bn-icon', rail), { opacity: 0 });
  ScrollTrigger.batch(cards, {
    start: 'top 88%',
    once: true,
    onEnter: batch => {
      gsap.fromTo(
        batch,
        { opacity: 0, y: 18, filter: 'blur(4px)' },
        {
          opacity: 1,
          y: 0,
          filter: 'blur(0px)',
          duration: 0.9,
          ease: EASE,
          stagger: 0.08,
          clearProps: 'opacity,filter,transform',
        }
      );
      gsap.fromTo(
        batch.map(c => c.querySelector('.bn-icon')),
        { opacity: 0, scale: 0.97, clipPath: 'inset(12% 0% 0% 0%)' },
        {
          opacity: 1,
          scale: 1,
          clipPath: 'inset(0% 0% 0% 0%)',
          duration: 1,
          ease: EASE,
          stagger: 0.08,
          delay: 0.25,
          clearProps: 'clipPath',
        }
      );
    },
  });
  gsap.utils.toArray<HTMLElement>('.bn-float', rail).forEach((f, i) => {
    gsap.to(f, {
      y: -6,
      duration: 2.6 + (i % 3) * 0.4,
      ease: 'sine.inOut',
      yoyo: true,
      repeat: -1,
      delay: i * 0.2,
    });
  });
}

// ---------- Live auctions: the panel stays put while each category takes a turn ----------
// Desktop only; below 941px the categories sit above the results and you tap them.
function startLiveStory() {
  const live = document.querySelector<HTMLElement>('[data-live]');
  const stage = live?.querySelector<HTMLElement>('[data-la-stage]');
  const panel = stage?.querySelector<HTMLElement>('.la-panel');
  if (!live || !stage || !panel) return;

  gsap.matchMedia().add('(min-width: 941px)', () => {
    const buttons = Array.from(
      live.querySelectorAll<HTMLButtonElement>('button[data-cat]')
    );
    const search = live.querySelector<HTMLInputElement>('[data-search]');
    const n = buttons.length;
    let top = 24;
    let ph = 0;
    let idx = Math.max(
      0,
      buttons.findIndex(b => b.getAttribute('aria-pressed') === 'true')
    );

    live.classList.add('is-story');
    const layout = () => {
      ph = panel.offsetHeight;
      top = Math.max(24, Math.round((window.innerHeight - ph) / 2));
      stage.style.setProperty('--stick-top', `${top}px`);
      stage.style.height = `${ph + (n - 1) * Math.round(window.innerHeight * 0.5)}px`;
    };
    layout();
    ScrollTrigger.addEventListener('refreshInit', layout);

    const st = ScrollTrigger.create({
      trigger: stage,
      start: () => `top top+=${top}`,
      end: () => `bottom top+=${top + ph}`,
      onUpdate: self => {
        const p = self.progress * n;
        const i = Math.min(n - 1, Math.floor(p));
        if (i !== idx && !search?.value.trim()) {
          idx = i;
          live.dispatchEvent(new CustomEvent('story:select', { detail: i }));
        }
        buttons.forEach((b, k) =>
          b.style.setProperty(
            '--p',
            k === idx ? String(Math.min(1, p - idx)) : '0'
          )
        );
      },
    });

    // Tapping a category scrolls to its turn.
    const goto = (e: Event) => {
      const i = (e as CustomEvent<number>).detail;
      window.scrollTo({
        top: st.start + ((st.end - st.start) * (i + 0.05)) / n,
        behavior: 'smooth',
      });
    };
    live.addEventListener('story:goto', goto);

    return () => {
      live.classList.remove('is-story');
      stage.style.height = '';
      stage.style.removeProperty('--stick-top');
      ScrollTrigger.removeEventListener('refreshInit', layout);
      live.removeEventListener('story:goto', goto);
    };
  });
}
