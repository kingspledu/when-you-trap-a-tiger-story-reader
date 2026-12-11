/* Volume 3 BGM Player — Hedwig OST Library + Web Audio 30% Ducking & Dual-Deck Crossfade */
(() => {
  'use strict';

  const STORAGE_KEY = 'tiger-bgm:' + location.pathname;

  class TigerBgmPlayer {
    constructor(manifestUrl = 'bgm-manifest.json?v=bgm-20261211') {
      this.manifestUrl = manifestUrl;
      this.manifest = null;
      this.ctx = null;
      this.masterGain = null;
      this.duckGain = null;
      this.voiceEQ = null;
      this.decks = [];
      this.activeIdx = 0;
      this.currentCueId = null;
      this.currentChapter = null;
      this.ducked = false;
      this.releaseTimer = null;
      this.loopSwitching = false;
      this.listeners = new Set();
      this.gestureArmed = false;

      const saved = this._loadPrefs();
      this.enabled = saved.enabled ?? true;
      this.baseVolume = saved.baseVolume ?? 0.35;
      this.duckRatio = saved.duckRatio ?? 0.30;

      this.ready = this._init();
    }

    _loadPrefs() {
      try {
        return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
      } catch {
        return {};
      }
    }

    _savePrefs() {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          enabled: this.enabled,
          baseVolume: this.baseVolume,
          duckRatio: this.duckRatio,
        }));
      } catch {}
    }

    onChange(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }

    _emit() {
      const state = this.getState();
      for (const fn of this.listeners) {
        try { fn(state); } catch {}
      }
    }

    getState() {
      const ch = this.currentChapter;
      const minCh = this.manifest?.min_chapter ?? 30;
      const cue = ch != null ? this.manifest?.chapters?.[String(ch)] || null : null;
      return {
        enabled: this.enabled,
        baseVolume: this.baseVolume,
        duckRatio: this.duckRatio,
        ducked: this.ducked,
        chapter: ch,
        minChapter: minCh,
        cue,
        active: Boolean(this.enabled && cue && this.currentCueId),
      };
    }

    async _init() {
      try {
        const res = await fetch(this.manifestUrl, { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        this.manifest = await res.json();
        const defs = this.manifest.defaults || {};
        const saved = this._loadPrefs();
        if (saved.enabled === undefined && defs.enabled !== undefined) this.enabled = Boolean(defs.enabled);
        if (saved.baseVolume === undefined && defs.base_volume !== undefined) this.baseVolume = Number(defs.base_volume);
        if (saved.duckRatio === undefined && defs.duck_ratio !== undefined) this.duckRatio = Number(defs.duck_ratio);
        this._emit();
        this._observeScrollChapters();
      } catch (err) {
        console.warn('[TigerBgmPlayer] Manifest load failed:', err);
      }
    }

    _ensureGraph() {
      if (this.ctx) return true;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return false;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.enabled ? this.baseVolume : 0;

      this.duckGain = this.ctx.createGain();
      this.duckGain.gain.value = this.ducked ? this.duckRatio : 1.0;

      // Subtle voice pocket EQ (active only while narration plays)
      this.voiceEQ = this.ctx.createBiquadFilter();
      this.voiceEQ.type = 'peaking';
      this.voiceEQ.frequency.value = 2200;
      this.voiceEQ.Q.value = 1.0;
      this.voiceEQ.gain.value = this.ducked ? -3.0 : 0.0;

      this.masterGain.connect(this.voiceEQ);
      this.voiceEQ.connect(this.duckGain);
      this.duckGain.connect(this.ctx.destination);

      for (let i = 0; i < 2; i++) {
        const el = document.createElement('audio');
        el.crossOrigin = 'anonymous';
        el.preload = 'auto';
        el.setAttribute('playsinline', '');
        const gain = this.ctx.createGain();
        gain.gain.value = 0;
        const src = this.ctx.createMediaElementSource(el);
        src.connect(gain);
        gain.connect(this.masterGain);

        const deck = { el, gain, src, cueId: null };
        el.addEventListener('timeupdate', () => this._onDeckTimeUpdate(i));
        el.addEventListener('ended', () => this._onDeckEnded(i));
        el.addEventListener('error', () => {
          console.warn('[TigerBgmPlayer] Audio load error on deck', i, el.src);
        });
        this.decks.push(deck);
      }
      return true;
    }

    _armGestureResume() {
      if (this.gestureArmed) return;
      this.gestureArmed = true;
      const resume = () => {
        this.gestureArmed = false;
        window.removeEventListener('pointerdown', resume, true);
        window.removeEventListener('keydown', resume, true);
        if (this.enabled && this.currentChapter != null) {
          this.setChapter(this.currentChapter, true);
        }
      };
      window.addEventListener('pointerdown', resume, true);
      window.addEventListener('keydown', resume, true);
    }

    _rampGain(gainParam, target, sec) {
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      const safeTarget = Math.max(0, target);
      try {
        gainParam.cancelScheduledValues(now);
        gainParam.setValueAtTime(gainParam.value, now);
        gainParam.linearRampToValueAtTime(safeTarget, now + Math.max(0.02, sec));
      } catch {
        gainParam.value = safeTarget;
      }
    }

    _dbToLinear(db) {
      return Math.pow(10, (Number(db) || 0) / 20);
    }

    async _playCue(cue, fadeSec = 2.5) {
      if (!this.enabled || !cue?.audio_url) return;
      if (!this._ensureGraph()) return;
      if (this.ctx.state === 'suspended') {
        try { await this.ctx.resume(); } catch { this._armGestureResume(); return; }
      }

      const prevIdx = this.activeIdx;
      const nextIdx = 1 - prevIdx;
      const prevDeck = this.decks[prevIdx];
      const nextDeck = this.decks[nextIdx];
      const normGain = this._dbToLinear(cue.gain_db || 0);

      nextDeck.cueId = cue.cue_id;
      if (nextDeck.el.src !== cue.audio_url) {
        nextDeck.el.src = cue.audio_url;
      }
      try { nextDeck.el.currentTime = 0; } catch {}
      this._rampGain(nextDeck.gain.gain, 0, 0.02);

      try {
        await nextDeck.el.play();
      } catch {
        this._armGestureResume();
        return;
      }

      this.activeIdx = nextIdx;
      this.currentCueId = cue.cue_id;
      this._rampGain(nextDeck.gain.gain, normGain, fadeSec);

      if (prevDeck && !prevDeck.el.paused) {
        this._rampGain(prevDeck.gain.gain, 0, fadeSec);
        const capturedPrev = prevDeck;
        setTimeout(() => {
          if (this.decks[this.activeIdx] !== capturedPrev) {
            capturedPrev.el.pause();
          }
        }, Math.round(fadeSec * 1000) + 120);
      }
      this._emit();
    }

    _onDeckTimeUpdate(idx) {
      if (!this.enabled || idx !== this.activeIdx || this.loopSwitching) return;
      const deck = this.decks[idx];
      const dur = deck.el.duration;
      if (!dur || !isFinite(dur) || dur < 15) return;
      const overlap = this.manifest?.defaults?.loop_overlap_sec ?? 5.0;
      if (dur - deck.el.currentTime <= overlap) {
        const cue = this.manifest?.chapters?.[String(this.currentChapter)];
        if (!cue) return;
        this.loopSwitching = true;
        this._playCue(cue, Math.min(4.0, overlap - 0.5)).finally(() => {
          setTimeout(() => { this.loopSwitching = false; }, 1500);
        });
      }
    }

    _onDeckEnded(idx) {
      if (!this.enabled || idx !== this.activeIdx) return;
      const cue = this.manifest?.chapters?.[String(this.currentChapter)];
      if (cue) this._playCue(cue, 1.5);
    }

    async setChapter(ch, force = false) {
      await this.ready;
      const chNum = Number(ch);
      if (!chNum) return;
      this.currentChapter = chNum;

      const minCh = this.manifest?.min_chapter ?? 30;
      const cue = chNum >= minCh ? this.manifest?.chapters?.[String(chNum)] : null;

      if (!this.enabled || !cue) {
        this._fadeOutAll(1.5);
        this.currentCueId = null;
        this._emit();
        return;
      }

      const activeDeck = this.decks[this.activeIdx];
      if (!force && this.currentCueId === cue.cue_id && activeDeck && !activeDeck.el.paused) {
        this._emit();
        return;
      }

      const fade = this.manifest?.defaults?.crossfade_sec ?? 3.0;
      await this._playCue(cue, Math.min(fade, 3.0));
    }

    setDucking(active) {
      const next = Boolean(active);
      if (this.releaseTimer) {
        clearTimeout(this.releaseTimer);
        this.releaseTimer = null;
      }
      const defs = this.manifest?.defaults || {};
      const attackSec = (defs.attack_ms ?? 300) / 1000;
      const holdMs = defs.hold_ms ?? 700;
      const releaseSec = (defs.release_ms ?? 1000) / 1000;

      if (next) {
        this.ducked = true;
        if (this.ctx && this.duckGain) {
          this._rampGain(this.duckGain.gain, this.duckRatio, attackSec);
          this._rampGain(this.voiceEQ.gain, -3.0, attackSec);
        }
        // Ensure BGM wakes up with narration if enabled and chapter >= 30
        if (this.enabled && this.currentChapter != null) {
          const activeDeck = this.decks[this.activeIdx];
          if (!activeDeck || activeDeck.el.paused) {
            this.setChapter(this.currentChapter, true);
          }
        }
        this._emit();
      } else {
        this.releaseTimer = setTimeout(() => {
          this.releaseTimer = null;
          this.ducked = false;
          if (this.ctx && this.duckGain) {
            this._rampGain(this.duckGain.gain, 1.0, releaseSec);
            this._rampGain(this.voiceEQ.gain, 0.0, releaseSec);
          }
          this._emit();
        }, holdMs);
      }
    }

    setEnabled(flag) {
      this.enabled = Boolean(flag);
      this._savePrefs();
      if (this.enabled) {
        if (this.ctx && this.masterGain) {
          this._rampGain(this.masterGain.gain, this.baseVolume, 0.35);
        }
        if (this.currentChapter != null) this.setChapter(this.currentChapter, true);
      } else {
        this._fadeOutAll(0.45);
        this.currentCueId = null;
      }
      this._emit();
    }

    setBaseVolume(v) {
      this.baseVolume = Math.max(0, Math.min(1, Number(v) || 0));
      this._savePrefs();
      if (this.ctx && this.masterGain && this.enabled) {
        this._rampGain(this.masterGain.gain, this.baseVolume, 0.12);
      }
      this._emit();
    }

    setDuckRatio(r) {
      this.duckRatio = Math.max(0, Math.min(1, Number(r)));
      this._savePrefs();
      if (this.ctx && this.duckGain && this.ducked) {
        this._rampGain(this.duckGain.gain, this.duckRatio, 0.15);
      }
      this._emit();
    }

    _fadeOutAll(sec = 0.8) {
      for (const d of this.decks) {
        if (!d.el.paused) {
          this._rampGain(d.gain.gain, 0, sec);
          const ref = d;
          setTimeout(() => {
            if (!this.enabled || this.decks[this.activeIdx] !== ref || !this.currentCueId) {
              ref.el.pause();
            }
          }, Math.round(sec * 1000) + 80);
        }
      }
    }

    stop() {
      this.ducked = false;
      this.currentCueId = null;
      this._fadeOutAll(0.3);
      this._emit();
    }

    _observeScrollChapters() {
      if (!('IntersectionObserver' in window)) return;
      const sections = document.querySelectorAll('section.chapter[id^="chapter-"]');
      if (!sections.length) return;
      const obs = new IntersectionObserver((entries) => {
        // Only follow scroll when narration is not actively ducking/controlling chapter
        if (this.ducked) return;
        for (const e of entries) {
          if (e.isIntersecting) {
            const m = e.target.id.match(/chapter-(\d+)/);
            if (m) {
              const ch = Number(m[1]);
              if (ch !== this.currentChapter) this.setChapter(ch);
            }
          }
        }
      }, { rootMargin: '-35% 0px -55% 0px', threshold: 0 });
      sections.forEach(s => obs.observe(s));
    }
  }

  window.TigerBgmPlayer = TigerBgmPlayer;
})();
