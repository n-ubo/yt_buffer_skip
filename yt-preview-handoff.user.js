// ==UserScript==
// @name         YT Preview Handoff
// @namespace    yt-preview-handoff
// @version      1.5.7
// @description  Keeps the hover preview playing until the real YouTube player is ready, then hands off at the same timestamp.
// @match        https://www.youtube.com/*
// @run-at       document-idle
// @grant        none
// @inject-into  page
// @downloadURL  https://raw.githubusercontent.com/n-ubo/yt_buffer_skip/master/yt-preview-handoff.user.js
// @updateURL    https://raw.githubusercontent.com/n-ubo/yt_buffer_skip/master/yt-preview-handoff.user.js
// ==/UserScript==

// Keeps the hover preview playing over the watch page until the real player
// is ready, then hands off at the same timestamp.

(() => {
  'use strict';

  if (window.__ytHandoffLoaded) return console.log('[handoff] already running');
  window.__ytHandoffLoaded = true;
  console.log('[handoff] loaded');

  const DEBUG = false;
  const log = (...a) => DEBUG && console.log('[handoff]', ...a);

  const P = HTMLMediaElement.prototype;
  const d = (k) => Object.getOwnPropertyDescriptor(P, k);
  const MUTED = d('muted');
  const VOL = d('volume');
  // Properties YouTube's preview player must not touch while we're borrowing the video.
  const GUARDED = ['src', 'srcObject', 'currentTime', 'muted', 'volume'].map((k) => [k, d(k)]);

  const NAV_WINDOW_MS = 1000;   // how long to wait for a navigation after the click
  const GIVE_UP_MS = 15000;     // max time the overlay stays up after navigating
  const SYNC_TOLERANCE = 0.35;  // seconds of drift we accept at handoff
  const PREVIEW_WAIT_MS = 2500; // early click: max wait for the preview to start before navigating anyway
  const SNAP_MS = 200;          // how often we save the current frame (shown if the video drops out)
  const FRAME_WAIT_MS = 1000;   // paused: max wait for the real player to paint a frame before handing off anyway
  const PROGRESS_S = 0.2;       // playing: how far the real player must advance before we trust it's playing
  const MAX_QUALITY = 'hd1080'; // highest quality we ask the preview to switch to
  const LEAD_S = 1.5;           // playing: seek the real player this far ahead of the preview, then wait for it there (doubles per retry)
  const MAX_SEEKS = 3;          // playing: stop chasing after this many seeks and hand off as soon as the real player plays
  const STALL_MS = 2000;        // preview stuck this long after navigating -> YouTube killed it, hand off right away
  const SMALL_SEEK_S = 1;       // the preview player may still nudge currentTime by this much (quality switches do)

  const QUALITY_ORDER = ['highres', 'hd2880', 'hd2160', 'hd1440', 'hd1080', 'hd720', 'large', 'medium', 'small', 'tiny'];
  const VIDEO_CSS = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;';

  // Muted hover previews show (auto-)captions, which cover most of the small
  // preview. Hide them there only; the real watch-page player keeps its captions.
  const noPreviewCaptions = document.createElement('style');
  noPreviewCaptions.textContent = `
    ytd-video-preview .ytp-caption-window-container,
    #video-preview .ytp-caption-window-container,
    #inline-preview-player .ytp-caption-window-container,
    ytd-video-preview .caption-window,
    #video-preview .caption-window { display: none !important; }
  `;
  (document.head || document.documentElement).appendChild(noPreviewCaptions);

  let state = null;
  let pending = null; // early click waiting for the preview to start
  let bypass = false; // lets our own re-dispatched click through

  // ---------- helpers ----------

  const mainPlayer = () =>
    document.querySelector('ytd-watch-flexy #movie_player') ||
    document.getElementById('movie_player');

  const isWatch = () => location.pathname.startsWith('/watch');

  // Shorts have their own player and flow; leave them alone entirely.
  const SHORTS_SEL = [
    'ytd-shorts', 'ytd-reel-shelf-renderer', 'ytd-reel-item-renderer', 'ytd-reel-video-renderer',
    'ytm-shorts-lockup-view-model', 'ytm-shorts-lockup-view-model-v2', 'a[href*="/shorts/"]',
  ].join(', ');
  const SHORTS_LINK = 'a[href*="/shorts/"]';
  const onShortsPage = () => location.pathname.startsWith('/shorts');
  const isShorts = (el) =>
    !!el?.closest?.(SHORTS_SEL) ||
    !!el?.closest?.('ytd-video-preview, #video-preview')?.querySelector(SHORTS_LINK);

  function findPreviewVideo(x, y) {
    for (const v of document.querySelectorAll('video')) {
      if (v.closest('ytd-watch-flexy, ytd-miniplayer')) continue; // that's the real player
      if (isShorts(v)) continue;
      if (v.paused || v.currentTime === 0 || v.readyState < 2) continue;
      const r = v.getBoundingClientRect();
      if (r.width < 50 || r.height < 30) continue;
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      return v;
    }
    return null;
  }

  // YouTube's inline player will try to kill the element once you navigate.
  // Block the calls it uses to do that while we're borrowing it, but remember them:
  // the same player and element are reused for the next hover, so they have to end
  // up in the state YouTube thinks they're in. Returns what was blocked.
  function guard(v) {
    const blocked = { src: null, load: false, muted: null, volume: null };
    const blockSrc = (apply) => { blocked.src = apply; blocked.load = false; };
    const noop = function () {};
    const isSrc = (n) => String(n).toLowerCase() === 'src';
    v.pause = noop;
    v.load = () => { blocked.load = true; };
    v.removeAttribute = function (n) {
      if (isSrc(n)) return blockSrc(() => v.removeAttribute('src'));
      return Element.prototype.removeAttribute.call(this, n);
    };
    v.setAttribute = function (n, val) {
      if (isSrc(n)) return blockSrc(() => v.setAttribute('src', val));
      return Element.prototype.setAttribute.call(this, n, val);
    };
    for (const [k, desc] of GUARDED) {
      Object.defineProperty(v, k, {
        configurable: true,
        get() { return desc.get.call(this); },
        // Block resets (e.g. back to 0 on teardown), but let the preview player make
        // the small seeks it uses to switch quality; blocking those stalls it.
        set(val) {
          if (k === 'src' || k === 'srcObject') blockSrc(() => { v[k] = val; });
          else if (k === 'muted' || k === 'volume') blocked[k] = val;
          else if (val > 0 && Math.abs(val - desc.get.call(this)) < SMALL_SEEK_S) desc.set.call(this, val);
        },
      });
    }
    return blocked;
  }

  function unguard(v) {
    for (const k of ['pause', 'load', 'removeAttribute', 'setAttribute', ...GUARDED.map(([k]) => k)]) delete v[k];
  }

  // The preview is a small YouTube player; ask it for a sharper stream now that
  // it's about to be shown big.
  function previewApi(v) {
    const pp = v.closest('.html5-video-player');
    if (pp?.getAvailableQualityLevels) return pp;
    return v.closest('ytd-player')?.getPlayer?.() || null;
  }

  const QUALITY_HEIGHT = { highres: 4320, hd2880: 2880, hd2160: 2160, hd1440: 1440, hd1080: 1080, hd720: 720, large: 480, medium: 360, small: 240, tiny: 144 };
  const QUALITY_RETRY_MS = 500;  // how often we check whether the preview is still below target
  const QUALITY_REASK_MS = 5000; // min time before asking for the same level again
  const QUALITY_MAX_ASKS = 3;    // every ask can make the preview refetch, so don't keep hammering it

  // The preview player picks its stream for the tiny thumbnail it lives in, and
  // keeps doing so after we move the video out. Tell it how big it is now, then
  // ask for the sharpest level that fits (capped at MAX_QUALITY). Called
  // repeatedly: the levels may not be known yet, and its auto mode drifts back.
  function upgradeQuality(s) {
    const api = s?.api;
    if (!api) return;
    try {
      const r = s.box.getBoundingClientRect();
      const w = Math.round(r.width), h = Math.round(r.height);
      if (w && h && (w !== s.sizedW || h !== s.sizedH)) {
        s.sizedW = w;
        s.sizedH = h;
        api.setInternalSize?.(w, h);
      }

      const levels = api.getAvailableQualityLevels?.() || [];
      const needH = Math.min(QUALITY_HEIGHT[MAX_QUALITY], h * (window.devicePixelRatio || 1));
      const allowed = QUALITY_ORDER.slice(QUALITY_ORDER.indexOf(MAX_QUALITY)).filter((q) => levels.includes(q));
      // Smallest level that covers the box, or the biggest allowed if none does.
      const best = allowed.filter((q) => QUALITY_HEIGHT[q] >= needH).pop() || allowed[0];
      if (!best) return log('no quality levels yet');

      // Trust the decoded frames, not what the player says it selected.
      // (Widescreen 1080p is shorter than 1080 rows, so compare as if 16:9.)
      const haveH = Math.max(s.v.videoHeight, s.v.videoWidth * 9 / 16);
      if (haveH >= QUALITY_HEIGHT[best] * 0.9) return;
      // The decoded frames lag the request by whatever was already buffered at the
      // old quality, so don't re-ask just because they haven't caught up yet. Each
      // ask can make the preview drop its buffer and refetch, which starves it and
      // competes with the real player for bandwidth.
      const now = performance.now();
      if (s.qAsks >= QUALITY_MAX_ASKS) return;
      if (s.qWant === best && now - s.qAt < QUALITY_REASK_MS) return;
      if (s.qWant === best && api.getPlaybackQuality?.() === best) return;
      s.qWant = best;
      s.qAt = now;
      s.qAsks++;
      api.setPlaybackQualityRange?.(best, best);
      api.setPlaybackQuality?.(best);
      log('preview quality ->', best, 'have', s.v.videoHeight + 'p', 'levels', levels.join(','));
    } catch (err) {
      log('quality upgrade failed', err);
    }
  }

  // Save the current frame, so if YouTube tears the preview down we show a
  // still image instead of a black box.
  function snapshot(s) {
    const v = s.v;
    if (v.readyState < 2 || !v.videoWidth) return;
    const c = s.snap;
    if (c.width !== v.videoWidth || c.height !== v.videoHeight) {
      c.width = v.videoWidth;
      c.height = v.videoHeight;
    }
    try { c.getContext('2d').drawImage(v, 0, 0); } catch {}
  }

  function makePlayIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '40');
    svg.setAttribute('height', '40');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M8 5v14l11-7z');
    path.setAttribute('fill', '#fff');
    svg.appendChild(path);
    const icon = document.createElement('div');
    Object.assign(icon.style, {
      position: 'absolute',
      left: '50%',
      top: '50%',
      width: '72px',
      height: '72px',
      transform: 'translate(-50%, -50%)',
      borderRadius: '50%',
      background: 'rgba(0, 0, 0, .55)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      opacity: '0',
      transition: 'opacity .15s',
      pointerEvents: 'none',
    });
    icon.appendChild(svg);
    return icon;
  }

  // ---------- lifecycle ----------

  function start(v, link) {
    cleanup(true);

    const api = previewApi(v); // before we move it out of the player
    const rect = v.getBoundingClientRect();
    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      left: rect.left + 'px',
      top: rect.top + 'px',
      width: rect.width + 'px',
      height: rect.height + 'px',
      zIndex: '2147483647',
      background: '#000',
      overflow: 'hidden',
      borderRadius: '12px',
      cursor: 'pointer',
      transition: 'left .25s ease, top .25s ease, width .25s ease, height .25s ease, border-radius .25s ease',
    });

    const snap = document.createElement('canvas');
    snap.style.cssText = VIDEO_CSS; // shown until the video itself is moved in
    const icon = makePlayIcon();

    const pl = mainPlayer();
    state = {
      v,
      link,
      moved: false,
      navRetried: false,
      box,
      snap,
      icon,
      api,
      home: { parent: v.parentNode, next: v.nextSibling, css: v.style.cssText },
      origMuted: MUTED.get.call(v),
      origVolume: VOL.get.call(v),
      blocked: null,
      css: '',
      userPaused: false,
      lastSnap: 0,
      lastQuality: 0,
      qWant: null,
      qAt: 0,
      qAsks: 0,
      lastPT: v.currentTime,
      lastPTAt: performance.now(),
      lastGoodT: v.currentTime,
      parked: false,
      lead: 0,
      seeks: 0,
      sizedW: 0,
      sizedH: 0,
      navigated: false,
      navAt: 0,
      placed: false,
      mutedMain: false,
      mainWasMuted: false,
      seekAt: 0,
      frameFor: null,
      frameOk: false,
      frameT0: 0,
      frameCT: 0,
      raf: 0,
      revertTimer: 0,
    };

    const s = state;
    s.blocked = guard(v);
    snapshot(s);
    box.appendChild(snap); // above the video, only shown when the video drops out
    box.appendChild(icon);
    document.body.appendChild(box);

    // We're inside a click, so unmuted playback is allowed.
    if (pl && pl.isMuted && !pl.isMuted()) {
      VOL.set.call(v, Math.min(1, (pl.getVolume?.() ?? 100) / 100));
      MUTED.set.call(v, false);
    }

    // Move the video only after the click has finished dispatching. Moving it during
    // the click takes the click target out of the thumbnail, so YouTube's own handler
    // no longer sees a click on that video and doesn't open the watch page.
    // (A move is a synchronous remove+insert, so the video keeps playing through it.)
    setTimeout(() => {
      if (state !== s) return;
      box.insertBefore(v, snap);
      v.style.cssText = VIDEO_CSS;
      s.css = v.style.cssText;
      s.moved = true;
      P.play.call(v).catch(() => {});
    }, 0);

    // Nothing navigated: retry YouTube's link once, then load the page the hard way.
    // No link (clicked some overlay on the preview) -> just give the video back.
    s.revertTimer = setTimeout(function check() {
      if (state !== s || s.navigated) return;
      if (!s.link) return cleanup(true);
      if (!s.navRetried) {
        s.navRetried = true;
        log('no navigation, retrying the link');
        go(s.link);
        s.revertTimer = setTimeout(check, NAV_WINDOW_MS);
        return;
      }
      log('still no navigation, loading the page');
      const href = s.link.href;
      cleanup(true);
      location.href = href;
    }, NAV_WINDOW_MS);

    log('started at', v.currentTime);
    state.raf = requestAnimationFrame(tick);
  }

  function togglePause() {
    const s = state;
    if (!s) return;
    s.userPaused = !s.userPaused;
    if (s.userPaused) P.pause.call(s.v);
    else P.play.call(s.v).catch(() => {});
    s.icon.style.opacity = s.userPaused ? '1' : '0';
    s.frameFor = null; // the real player has to show a frame in the new state first
    s.parked = false;
    s.lastPTAt = performance.now();
    log(s.userPaused ? 'paused' : 'resumed');
  }

  function place(r) {
    const b = state.box;
    b.style.left = r.left + 'px';
    b.style.top = r.top + 'px';
    b.style.width = r.width + 'px';
    b.style.height = r.height + 'px';
    if (!state.placed) {
      state.placed = true;
      b.style.borderRadius = '0';
      const s = state;
      setTimeout(() => { if (state === s) b.style.transition = 'none'; }, 300);
    }
  }

  function tick() {
    if (!state) return;
    const s = state;
    const v = s.v;
    if (!s.moved) {
      s.raf = requestAnimationFrame(tick);
      return;
    }

    // YouTube's preview player keeps restyling "its" video; keep ours.
    if (v.style.cssText !== s.css) v.style.cssText = VIDEO_CSS;

    // Show the last saved frame whenever the video has nothing to show.
    const live = v.readyState >= 2 && v.videoWidth > 0;
    s.snap.style.visibility = live ? 'hidden' : 'visible';
    if (live && v.currentTime !== s.lastPT) {
      s.lastPT = v.currentTime;
      s.lastPTAt = performance.now();
      s.lastGoodT = v.currentTime;
    }
    if (live && performance.now() - s.lastSnap > SNAP_MS) {
      s.lastSnap = performance.now();
      snapshot(s);
    }
    // Only touch the preview's quality once the watch page is on its way; doing it
    // during the click makes the preview rebuffer (and YouTube show its toast).
    if (s.navigated && performance.now() - s.lastQuality > QUALITY_RETRY_MS) {
      s.lastQuality = performance.now();
      upgradeQuality(s);
    }

    // Keep the preview in the play/pause state the user chose.
    if (s.userPaused && !v.paused) P.pause.call(v);
    else if (!s.userPaused && v.paused && live && !v.ended) P.play.call(v).catch(() => {});

    if (s.navigated) {
      if (performance.now() - s.navAt > GIVE_UP_MS) return abandon('timed out');
      // YouTube tears down the preview player after navigating; once it stops feeding
      // the video, it freezes. Don't sit on a frozen frame, hand over now.
      if (!s.userPaused && performance.now() - s.lastPTAt > STALL_MS) return abandon('preview stalled');

      const pl = document.querySelector('ytd-watch-flexy:not([hidden]) #movie_player');
      if (pl) {
        const r = pl.getBoundingClientRect();
        if (r.width > 100 && r.height > 50) place(r);
      }
      if (tryHandoff()) return;
    }

    s.raf = requestAnimationFrame(tick);
  }

  // True once the real player has actually painted a frame at the current position,
  // so revealing it doesn't flash black. When playing, it also has to be really
  // playing (time moving forward), not stuck buffering after its first frame.
  function frameShown(mv) {
    const s = state;
    if (s.frameFor !== mv) {
      s.frameFor = mv;
      s.frameOk = false;
      s.frameT0 = performance.now();
      s.frameCT = mv.currentTime;
      mv.requestVideoFrameCallback?.(() => {
        if (state === s && s.frameFor === mv) s.frameOk = true;
      });
    }
    const waited = performance.now() - s.frameT0;
    if (s.userPaused) {
      if (s.frameOk || waited > FRAME_WAIT_MS) return true;
      return !mv.requestVideoFrameCallback && waited > 150;
    }
    // Playing: no timeout here. If the real player is still buffering, the preview
    // keeps covering it (tryHandoff re-seeks if it drifts; GIVE_UP_MS is the backstop).
    const painted = s.frameOk || !mv.requestVideoFrameCallback;
    return painted && mv.currentTime - s.frameCT >= PROGRESS_S;
  }

  function seekMain(pl, t) {
    pl.seekTo(t, true);
    state.seekAt = performance.now();
    state.frameFor = null;
  }

  // Returns true once the handoff is done.
  function tryHandoff() {
    if (!isWatch()) return false;
    const s = state;
    const pl = mainPlayer();
    const mv = pl?.querySelector('video.html5-main-video');
    if (!pl || !mv || mv === s.v) return false;

    // Keep the real player quiet so you don't get double audio during the gap.
    if (!s.mutedMain && pl.mute) {
      s.mainWasMuted = !!pl.isMuted?.();
      pl.mute();
      s.mutedMain = true;
    }
    // Paused on the preview -> keep the real player paused too.
    if (s.userPaused && !mv.paused) pl.pauseVideo?.();

    if (pl.classList.contains('ad-showing')) return false;
    // Seek as soon as the real player knows the video, so it doesn't first buffer
    // from the start just to throw that away.
    if (mv.readyState < 1) return false;

    const now = performance.now();
    const target = s.v.currentTime;
    const ahead = mv.currentTime - target; // > 0: real player is ahead of the preview

    if (s.userPaused) {
      if (Math.abs(ahead) > SYNC_TOLERANCE) {
        if (now - s.seekAt > 1000) seekMain(pl, target);
        return false;
      }
      if (mv.readyState < 2 || !frameShown(mv)) return false;
      log('handoff at', mv.currentTime, '(paused)');
      finish();
      return true;
    }

    // Playing. Seeking the real player to where the preview is *now* never lands:
    // by the time it has buffered, the preview has moved on, so it seeks again,
    // and every seek is a rebuffer (that's what triggers YouTube's
    // "experiencing interruptions" toast). Instead seek ahead, hold it paused there,
    // and start it when the preview arrives. Too slow? Retry further ahead.
    if (ahead < -SYNC_TOLERANCE || ahead > s.lead + 1) {
      if (s.seeks < MAX_SEEKS) {
        if (now - s.seekAt < 500) return false;
        s.lead = LEAD_S * 2 ** s.seeks;
        s.seeks++;
        s.parked = true;
        pl.pauseVideo?.();
        seekMain(pl, target + s.lead);
        log('seek', s.seeks, 'main to', target + s.lead, 'lead', s.lead);
        return false;
      }
      // Out of retries: stop chasing, hand off as soon as it really plays (small jump).
      s.parked = false;
    } else if (s.parked) {
      if (ahead > 0.1) {
        if (!mv.paused) pl.pauseVideo?.(); // hold it until the preview gets there
        return false;
      }
      s.parked = false;
      s.frameFor = null;
      log('preview reached', mv.currentTime, 'starting main');
    }

    if (mv.paused) {
      pl.playVideo?.();
      return false;
    }
    if (mv.readyState < 3 || !frameShown(mv)) return false;

    log('handoff at', mv.currentTime, 'drift', ahead.toFixed(2));
    finish();
    return true;
  }

  // Give up on the overlay, but leave the real player where the preview was and playing,
  // instead of wherever it happened to be (often the very start).
  function abandon(why) {
    const s = state;
    log('abandon:', why);
    const pl = mainPlayer();
    const mv = pl?.querySelector('video.html5-main-video');
    if (isWatch() && pl && mv && mv !== s.v) {
      if (Math.abs(mv.currentTime - s.lastGoodT) > SYNC_TOLERANCE) pl.seekTo?.(s.lastGoodT, true);
      if (s.userPaused) pl.pauseVideo?.();
      else pl.playVideo?.();
    }
    cleanup();
  }

  function finish() {
    const s = state;
    MUTED.set.call(s.v, true);
    if (s.mutedMain && !s.mainWasMuted) mainPlayer()?.unMute?.();
    s.mutedMain = false;
    s.box.style.pointerEvents = 'none'; // clicks go to the real player from here on
    s.box.style.transition = 'opacity .15s';
    s.box.style.opacity = '0';
    setTimeout(() => { if (state === s) cleanup(); }, 160);
  }

  function cleanup(revert = false) {
    if (!state) return;
    const s = state;
    state = null;

    cancelAnimationFrame(s.raf);
    clearTimeout(s.revertTimer);

    if (s.mutedMain && !s.mainWasMuted) mainPlayer()?.unMute?.();

    if (!revert) P.pause.call(s.v);
    MUTED.set.call(s.v, s.blocked.muted ?? s.origMuted);
    VOL.set.call(s.v, s.blocked.volume ?? s.origVolume);

    unguard(s.v);
    s.v.style.cssText = s.home.css;
    // Put the video back even if YouTube has detached the preview for now: it keeps
    // the player around for the next hover, and without its video that stays black.
    const { parent, next } = s.home;
    const replaced = parent && [...parent.querySelectorAll('video')].some((o) => o !== s.v);
    if (parent && !replaced) parent.insertBefore(s.v, next?.parentNode === parent ? next : null);
    else s.v.remove();
    releasePlayer(s);
    s.box.remove();
    log('cleaned up', revert ? '(reverted)' : '');
  }

  // Undo what we did to the preview player and catch it up on what we blocked.
  function releasePlayer(s) {
    try {
      s.blocked.src?.();
      if (s.blocked.load) s.v.load();
      // No arguments = follow the thumbnail's size again. Otherwise the next preview
      // is laid out at watch-page size and mostly falls outside its thumbnail.
      if (s.sizedW) s.api?.setInternalSize?.();
      if (s.qAsks) s.api?.setPlaybackQualityRange?.('auto', 'auto');
    } catch (err) {
      log('restoring the preview player failed', err);
    }
  }

  // ---------- early clicks ----------

  // Only hold clicks on thumbnails (where previews play), not titles/channel links.
  function onThumbnail(e, a) {
    if (e.target.closest('ytd-video-preview, #video-preview')) return true;
    const img = a.querySelector('img');
    if (!img) return false;
    const r = img.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  }

  // The watch link a click on a preview / thumbnail belongs to, for when YouTube doesn't navigate.
  function watchLink(el) {
    const LINK = 'a[href*="/watch"]';
    return el.closest?.(LINK) ||
      el.closest?.('ytd-video-preview, #video-preview, ytd-rich-item-renderer, ytd-video-renderer, ' +
        'ytd-compact-video-renderer, ytd-grid-video-renderer, yt-lockup-view-model')?.querySelector(LINK) ||
      null;
  }

  // Re-fire the click on YouTube's own link so it does its normal in-page navigation.
  function go(a) {
    if (!a.isConnected) { location.href = a.href; return; }
    bypass = true;
    try { a.click(); } finally { bypass = false; }
  }

  function clearPending() {
    if (!pending) return;
    cancelAnimationFrame(pending.raf);
    document.documentElement.style.cursor = pending.prevCursor;
    pending = null;
  }

  function waitForPreview(a, x, y) {
    const root = document.documentElement;
    pending = { a, x, y, raf: 0, t0: performance.now(), prevCursor: root.style.cursor };
    root.style.cursor = 'progress';
    log('early click, waiting for preview');

    const loop = () => {
      if (!pending) return;
      const p = pending;
      const v = findPreviewVideo(p.x, p.y);
      if (v && v.currentTime > 0.1) {
        log('preview started, navigating');
        clearPending();
        start(v, p.a);
        go(p.a);
        return;
      }
      if (performance.now() - p.t0 > PREVIEW_WAIT_MS) {
        log('no preview, navigating anyway');
        clearPending();
        go(p.a);
        return;
      }
      p.raf = requestAnimationFrame(loop);
    };
    pending.raf = requestAnimationFrame(loop);
  }

  // ---------- events ----------

  document.addEventListener('click', (e) => {
    if (bypass) return;
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;

    // Click on our overlay = play/pause, like the real player.
    if (state && state.box.contains(e.target)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      togglePause();
      return;
    }

    if (e.target.closest?.('button, [role="button"], .ytp-button, yt-icon-button')) return;
    if (onShortsPage() || isShorts(e.target)) return;

    // Preview already playing: hand it off and let the click navigate normally.
    const v = findPreviewVideo(e.clientX, e.clientY);
    if (v) {
      clearPending();
      start(v, watchLink(e.target));
      return;
    }

    // Second click while we're waiting: stop waiting and just go.
    if (pending) {
      e.preventDefault();
      e.stopImmediatePropagation();
      const a = pending.a;
      clearPending();
      go(a);
      return;
    }

    // Clicked a thumbnail before its preview started: hold the navigation.
    const a = e.target.closest?.('a[href*="/watch"]');
    if (!a || !onThumbnail(e, a)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    waitForPreview(a, e.clientX, e.clientY);
  }, true); // capture phase: grab it before YouTube reacts to the click

  // Space / K while the overlay is up = play/pause, like the real player.
  document.addEventListener('keydown', (e) => {
    if (!state || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key !== ' ' && e.key !== 'k' && e.key !== 'K') return;
    if (e.target.closest?.('input, textarea, [contenteditable=""], [contenteditable="true"]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    togglePause();
  }, true);

  document.addEventListener('yt-navigate-start', () => {
    if (pending) clearPending(); // navigated some other way, drop the wait
    if (!state) return;
    if (state.navigated) return cleanup(); // navigating somewhere else again
    state.navigated = true;
    state.navAt = performance.now();
    clearTimeout(state.revertTimer);
    upgradeQuality(state); // again, in case the levels weren't known yet at click time
  });

  document.addEventListener('yt-navigate-finish', () => {
    if (state && !isWatch()) cleanup();
  });

  window.addEventListener('popstate', () => cleanup());
})();
