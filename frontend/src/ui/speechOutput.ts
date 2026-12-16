export const PREFERRED_VOICE = 'en-US-BrianMultilingualNeural';
const MAX_SEGMENT_LENGTH = 420;
const FIRST_STREAM_SEGMENT_MIN = 72;

export type VoiceEntry = { name: string; friendlyName: string; locale: string };
export type SpeechPhase = 'idle' | 'warming' | 'loading' | 'speaking-edge' | 'speaking-browser' | 'paused' | 'ended' | 'error';
export type SpeechSnapshot = { messageId: string | null; phase: SpeechPhase; service: 'idle' | 'connecting' | 'ready' | 'unavailable'; detail: string };

export function preferredVoice(voices: VoiceEntry[]): VoiceEntry | undefined {
  return voices.find(voice => voice.name === PREFERRED_VOICE && voice.locale === 'en-US');
}

export function speechText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`[^`]*`|<[^>]*>/g, match => match.startsWith('`') ? match : ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function speechSegments(text: string, limit = MAX_SEGMENT_LENGTH): string[] {
  const remaining = text.trim();
  if (!remaining) return [];
  const segments: string[] = [];
  let rest = remaining;
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    const sentence = [...window.matchAll(/[.!?](?:["'”’)]*)\s/g)].pop();
    let end = sentence && sentence.index! > limit * .55 ? sentence.index! + sentence[0].length : window.lastIndexOf(' ');
    if (end < 1) end = limit;
    segments.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trimStart();
  }
  if (rest) segments.push(rest);
  return segments;
}

type RequestResult = { blob?: Blob; error?: unknown; retryable?: boolean };
const transientStatus = (status: number) => status === 408 || status >= 500;
type Dependencies = {
  fetcher?: typeof fetch;
  synth?: SpeechSynthesis | null;
  makeUtterance?: (text: string) => SpeechSynthesisUtterance;
  makeAudio?: () => HTMLAudioElement;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
};

export class SpeechOutput {
  private fetcher: typeof fetch;
  private synth: SpeechSynthesis | null;
  private makeUtterance: (text: string) => SpeechSynthesisUtterance;
  private makeAudio: () => HTMLAudioElement;
  private createObjectURL: (blob: Blob) => string;
  private revokeObjectURL: (url: string) => void;
  private state: SpeechSnapshot = { messageId: null, phase: 'idle', service: 'idle', detail: '' };
  private generation = 0;
  private textParts: string[] = [];
  private part = 0;
  private streaming = false;
  private streamText = '';
  private streamCursor = 0;
  private paused = false;
  private edgeFailed = false;
  private voiceReady = false;
  private voiceStatusPromise: Promise<void> | null = null;
  private controllers = new Set<AbortController>();
  private voiceControllers = new Set<AbortController>();
  private disposed = false;
  private audio: HTMLAudioElement | null = null;
  private edgeAudioReady = false;
  private utterance: SpeechSynthesisUtterance | null = null;
  private objectUrl: string | null = null;
  private prepared: { index: number; result: Promise<RequestResult> } | null = null;
  private engine: 'edge' | 'browser' | null = null;
  private readonly browserLeadSegments = 1;
  private startWithBrian = false;
  private fixedVoice?: { engine: 'edge' | 'browser'; voice?: SpeechSynthesisVoice };
  private hasRetriedConnection = false;
  private retryConnectionPending = false;
  private reconnectPromise: Promise<void> | null = null;
  private connectionGeneration = 0;
  private connectionRetryable = false;
  private partRequestId = 0;

  constructor(
    private api: string,
    private getToken: () => string,
    private onChange: (state: SpeechSnapshot) => void,
    dependencies: Dependencies = {},
  ) {
    this.fetcher = dependencies.fetcher || globalThis.fetch.bind(globalThis);
    this.synth = dependencies.synth === undefined ? window.speechSynthesis || null : dependencies.synth;
    this.makeUtterance = dependencies.makeUtterance || (text => new SpeechSynthesisUtterance(text));
    this.makeAudio = dependencies.makeAudio || (() => new Audio());
    this.createObjectURL = dependencies.createObjectURL || (blob => URL.createObjectURL(blob));
    this.revokeObjectURL = dependencies.revokeObjectURL || (url => URL.revokeObjectURL(url));
  }

  snapshot(): SpeechSnapshot { return this.state; }

  private update(update: Partial<SpeechSnapshot>) {
    // Keep playback status and retry guidance visible while the catalogue settles.
    if (this.fixedVoice && update.service && !update.phase) update = { service: update.service };
    this.state = { ...this.state, ...update };
    this.onChange(this.state);
  }

  warmup() {
    if (this.reconnectPromise) return this.reconnectPromise;
    if (this.disposed || this.voiceStatusPromise || this.voiceReady || !this.getToken()) return this.voiceStatusPromise;
    const connection = this.connectionGeneration;
    this.update({ service: 'connecting', detail: 'Waking the speech service. Browser speech is available while it starts.' });
    const promise = this.loadVoices(connection).then(found => {
      if (connection !== this.connectionGeneration || !found) return;
      this.voiceReady = true;
      this.update({ service: 'ready', detail: 'Brian voice is ready.' });
      this.prepareHandoff(this.generation);
    }).finally(() => {
      if (this.voiceStatusPromise !== promise) return;
      this.voiceStatusPromise = null;
      if (!this.voiceReady && this.connectionRetryable) this.scheduleReconnect();
    });
    this.voiceStatusPromise = promise;
    return promise;
  }

  reconnect(): Promise<void> {
    if (this.disposed || !this.getToken()) return Promise.resolve();
    this.hasRetriedConnection = true;
    this.retryConnectionPending = false;
    if (this.reconnectPromise) return this.reconnectPromise;
    const promise = this.runReconnect(this.connectionGeneration).finally(() => {
      if (this.reconnectPromise === promise) this.reconnectPromise = null;
    });
    this.reconnectPromise = promise;
    return promise;
  }

  private async runReconnect(connection: number) {
    await this.voiceStatusPromise;
    if (connection !== this.connectionGeneration) return;
    this.voiceReady = false;
    this.edgeFailed = true;
    this.prepared = null;
    this.update({ service: 'connecting', detail: 'Checking Brian voice and audio generation. Browser speech remains available.' });
    const found = await this.loadVoices(connection);
    if (connection !== this.connectionGeneration || !found) return;
    const result = await this.requestAudio('This is a speech service connection test.');
    if (connection !== this.connectionGeneration) return;
    if (result.error || !result.blob) {
      this.update({ service: 'unavailable', detail: `Brian voice was found, but audio generation failed${result.error instanceof Error ? ` (${result.error.message})` : ''}. Browser speech remains available; press Reconnect to retry.` });
      return;
    }
    this.voiceReady = true;
    this.edgeFailed = false;
    this.update({ service: 'ready', detail: 'Brian voice and audio generation are ready.' });
    this.prepareHandoff(this.generation);
  }

  private playbackActive() {
    return !this.disposed && this.state.messageId !== null && !['idle', 'ended', 'error'].includes(this.state.phase);
  }

  private scheduleReconnect() {
    if (!this.playbackActive() || this.hasRetriedConnection) return;
    this.retryConnectionPending = true;
    this.maybeReconnect();
  }

  private maybeReconnect() {
    if (this.retryConnectionPending && this.playbackActive() && !this.paused && !this.hasRetriedConnection) {
      void this.reconnect();
    }
  }

  private cancelConnection() {
    this.connectionGeneration++;
    this.voiceControllers.forEach(controller => controller.abort());
    this.voiceControllers.clear();
    this.voiceStatusPromise = null;
    this.reconnectPromise = null;
    this.retryConnectionPending = false;
    if (!this.voiceReady && this.state.service === 'connecting') this.update({ service: 'idle' });
  }

  private async loadVoices(connection: number): Promise<boolean> {
    let lastFailure = 'no response';
    this.connectionRetryable = false;
    for (let attempt = 0; attempt < 6 && connection === this.connectionGeneration; attempt++) {
      const controller = new AbortController();
      this.voiceControllers.add(controller);
      const timeout = window.setTimeout(() => controller.abort(), 12_000);
      try {
        const response = await this.fetcher(this.api + '/api/voices', {
          headers: { Authorization: 'Bearer ' + this.getToken() }, signal: controller.signal,
        });
        if (connection !== this.connectionGeneration) return false;
        if (response.ok) {
          const result = await response.json() as { voices?: VoiceEntry[] };
          if (connection !== this.connectionGeneration) return false;
          if (Array.isArray(result.voices) && preferredVoice(result.voices)) {
            return true;
          }
          this.update({ service: 'unavailable', detail: 'Brian is not available from the speech service. Browser speech remains available.' });
          return false;
        }
        lastFailure = `HTTP ${response.status}`;
        try {
          const body = await response.json() as { error?: unknown };
          if (typeof body.error === 'string') lastFailure += `: ${body.error.slice(0, 140)}`;
        } catch { /* status is still useful when the server has no JSON error body */ }
        if (connection !== this.connectionGeneration) return false;
        if (!transientStatus(response.status)) {
          this.update({ service: 'unavailable', detail: `Brian voice catalogue request failed (${lastFailure}). Check the speech backend deployment and API URL. Browser speech remains available.` });
          return false;
        }
      } catch (error) {
        if (connection !== this.connectionGeneration) return false;
        lastFailure = controller.signal.aborted
          ? 'request timed out'
          : error instanceof Error ? error.message.slice(0, 140) : 'network request failed';
      }
      finally {
        window.clearTimeout(timeout);
        this.voiceControllers.delete(controller);
      }
      if (attempt < 5 && connection === this.connectionGeneration) {
        const delay = new AbortController();
        this.voiceControllers.add(delay);
        await new Promise<void>(resolve => {
          const timer = window.setTimeout(resolve, 3000);
          delay.signal.addEventListener('abort', () => { window.clearTimeout(timer); resolve(); }, { once: true });
        });
        this.voiceControllers.delete(delay);
      }
    }
    if (connection === this.connectionGeneration) {
      this.connectionRetryable = true;
      this.update({ service: 'unavailable', detail: `Brian voice catalogue could not be reached after 6 attempts (last result: ${lastFailure}). Check the speech backend deployment and API URL. Browser speech remains available; press Reconnect to retry.` });
    }
    return false;
  }

  unlock() {
    if (this.audio) return;
    const audio = this.makeAudio();
    this.audio = audio;
    audio.src = 'data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEARKwAAESsAAABAAgAZGF0YQEAAACA';
    void audio.play().then(() => {
      if (audio.src.startsWith('data:')) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    }).catch(() => {});
  }

  play(messageId: string, markdown: string) {
    this.playParts(messageId, speechSegments(speechText(markdown)), 'adaptive');
  }

  playParts(messageId: string, parts: string[], policy: 'single' | 'adaptive' = 'single') {
    if (!parts.length) return;
    this.stop(false);
    this.hasRetriedConnection = false;
    this.startWithBrian = this.voiceReady;
    if (policy === 'single') {
      this.fixedVoice = this.voiceReady ? { engine: 'edge' } : { engine: 'browser', voice: this.browserVoice() };
    }
    this.streaming = false;
    this.textParts = parts;
    this.generation++;
    this.part = 0;
    this.paused = false;
    this.edgeFailed = false;
    this.prepared = null;
    this.update({ messageId, phase: 'loading', detail: 'Preparing speech…' });
    this.unlock();
    if (!this.voiceReady) void this.warmup();
    void this.playPart(this.generation);
  }

  startStreaming(messageId: string) {
    this.stop(false);
    this.hasRetriedConnection = false;
    this.startWithBrian = this.voiceReady;
    this.textParts = [];
    this.part = 0;
    this.paused = false;
    this.edgeFailed = false;
    this.prepared = null;
    this.streaming = true;
    this.streamText = '';
    this.streamCursor = 0;
    this.generation++;
    this.update({ messageId, phase: 'loading', detail: 'Waiting for the answer…' });
    this.unlock();
    if (!this.voiceReady) void this.warmup();
  }

  appendStreaming(messageId: string, markdown: string) {
    if (!this.streaming || this.state.messageId !== messageId) return;
    const nextText = speechText(markdown);
    if (nextText.length > this.streamText.length) this.streamText = nextText;
    this.queueStreamingParts(false);
    if (!this.paused && this.state.detail === 'Waiting for more answer…' && this.part < this.textParts.length) {
      void this.playPart(this.generation);
    } else this.prepareStreamingNext(this.generation);
  }

  finishStreaming(messageId: string, markdown: string) {
    if (!this.streaming || this.state.messageId !== messageId) return;
    const finalText = speechText(markdown);
    if (finalText.length > this.streamText.length) this.streamText = finalText;
    this.queueStreamingParts(true);
    this.streaming = false;
    if (!this.textParts.length) {
      this.generation++;
      this.update({ phase: 'ended', detail: 'Finished.' });
      return;
    }
    if (this.state.detail === 'Waiting for the answer…' || this.state.detail === 'Waiting for more answer…') {
      void this.playPart(this.generation);
    }
  }

  private queueStreamingParts(final: boolean) {
    while (true) {
      let from = this.streamCursor;
      while (/\s/u.test(this.streamText[from] || '')) from++;
      const remaining = this.streamText.slice(from);
      if (!remaining) return;
      let end = 0;
      const sentence = /[.!?](?:["'”’)]*)(?:\s|$)/gu;
      const firstSentence = sentence.exec(remaining);
      if (firstSentence) end = firstSentence.index + firstSentence[0].length;
      if (final) end = remaining.length;
      else if (!end && remaining.length >= MAX_SEGMENT_LENGTH) {
        const first = speechSegments(remaining)[0];
        end = first ? remaining.indexOf(first) + first.length : 0;
      } else if (!end && this.textParts.length === 0 && remaining.length >= FIRST_STREAM_SEGMENT_MIN) {
        const bound = Math.min(120, remaining.length - 1);
        const space = remaining.lastIndexOf(' ', bound);
        if (space >= FIRST_STREAM_SEGMENT_MIN - 24) end = space;
      }
      if (!end) return;
      const part = remaining.slice(0, end).trim();
      this.streamCursor = from + end;
      if (part) this.textParts.push(part);
      if (!final && this.textParts.length === 1 && !this.engine) {
        void this.playPart(this.generation);
      }
    }
  }

  toggle(messageId: string, markdown: string) {
    if (this.state.messageId !== messageId || this.state.phase === 'idle' || this.state.phase === 'ended' || this.state.phase === 'error') {
      this.play(messageId, markdown);
    } else if (this.state.phase === 'paused') {
      this.resume();
    } else {
      this.pause();
    }
  }

  private async playPart(generation: number) {
    if (generation !== this.generation || this.paused) return;
    const requestId = ++this.partRequestId;
    if (this.part >= this.textParts.length) {
      if (this.streaming) {
        this.engine = null;
        this.update({ phase: 'loading', detail: 'Waiting for more answer…' });
        return;
      }
      this.generation++;
      this.cancelConnection();
      this.controllers.forEach(controller => controller.abort());
      this.controllers.clear();
      this.update({ phase: 'ended', detail: 'Finished.' });
      this.engine = null;
      return;
    }
    if (this.fixedVoice?.engine === 'browser' || (!this.startWithBrian && this.part < this.browserLeadSegments)
      || (this.prepared && this.prepared.index > this.part)) {
      this.playBrowserPart(generation);
      return;
    }
    if (!this.voiceReady && this.state.service === 'connecting' && this.voiceStatusPromise && !this.reconnectPromise) {
      this.update({ phase: 'loading', detail: 'Preparing Brian audio…' });
      await this.voiceStatusPromise;
      if (generation !== this.generation || this.paused || requestId !== this.partRequestId) return;
    }
    if (this.voiceReady && !this.edgeFailed) {
      this.engine = 'edge';
      this.update({ phase: 'loading', detail: 'Preparing Brian audio…' });
      const result = this.prepared?.index === this.part ? await this.prepared.result : await this.requestAudio(this.textParts[this.part]);
      if (generation !== this.generation || this.paused || requestId !== this.partRequestId) return;
      this.prepared = null;
      if (result.error || !result.blob) {
        this.voiceReady = false;
        this.failBrian(generation, `Brian audio failed${result.error instanceof Error ? ` (${result.error.message})` : ''}.`);
        if (result.retryable) this.scheduleReconnect();
        return;
      }
      this.playEdgeBlob(result.blob, generation);
      return;
    }
    this.playBrowserPart(generation);
  }

  private failBrian(generation: number, reason: string) {
    if (generation !== this.generation) return;
    this.edgeFailed = true;
    this.clearAudioSource();
    if (this.fixedVoice) {
      this.voiceReady = false;
      this.update({ service: 'unavailable', phase: 'error', detail: reason });
      return;
    }
    this.update({ service: 'unavailable', phase: 'speaking-browser', detail: `${reason} Continuing with the available browser voice.` });
    this.playBrowserPart(generation);
  }

  private playEdgeBlob(blob: Blob, generation: number) {
    if (!this.audio) this.audio = this.makeAudio();
    if (this.objectUrl) this.revokeObjectURL(this.objectUrl);
    this.objectUrl = this.createObjectURL(blob);
    const audio = this.audio;
    this.edgeAudioReady = true;
    audio.onended = () => {
      if (generation !== this.generation) return;
      this.edgeAudioReady = false;
      this.part++;
      void this.playPart(generation);
    };
    audio.onerror = () => this.failBrian(generation, 'Brian audio could not play.');
    audio.src = this.objectUrl;
    this.update({ phase: 'speaking-edge', detail: 'Speaking with Brian.' });
    void audio.play().catch(() => this.failBrian(generation, 'Audio could not start.'));
    if (this.part + 1 < this.textParts.length && !this.prepared) {
      const nextPart = this.part + 1;
      this.prepared = { index: nextPart, result: this.requestAudio(this.textParts[nextPart]) };
    } else if (this.streaming) {
      this.prepareStreamingNext(generation);
    }
  }

  private prepareStreamingNext(generation: number) {
    if (generation !== this.generation || !this.streaming || this.prepared || !this.voiceReady || this.edgeFailed) return;
    const nextPart = this.engine === 'browser' ? Math.max(this.part + 1, this.browserLeadSegments) : this.part + 1;
    if (nextPart < this.textParts.length) this.prepared = { index: nextPart, result: this.requestAudio(this.textParts[nextPart]) };
  }

  private browserVoice() {
    const voices = this.synth?.getVoices() ?? [];
    return voices.find(voice => /daniel/i.test(voice.name) && /^en[-_]GB$/i.test(voice.lang)) || voices.find(voice => /daniel/i.test(voice.name));
  }

  private playBrowserPart(generation: number) {
    if (generation !== this.generation || this.paused) return;
    if (!this.synth) {
      this.update({ phase: 'error', detail: 'Speech is unavailable in this browser. Connect again later.' });
      return;
    }
    const utterance = this.makeUtterance(this.textParts[this.part]);
    const daniel = this.fixedVoice ? this.fixedVoice.voice : this.browserVoice();
    if (daniel) utterance.voice = daniel;
    utterance.lang = daniel?.lang || 'en-GB';
    utterance.onend = () => {
      if (generation !== this.generation) return;
      this.utterance = null;
      this.engine = null;
      this.part++;
      void this.playPart(generation);
    };
    utterance.onerror = event => {
      if (generation !== this.generation) return;
      const retry = this.fixedVoice ? '' : ' Press Play to retry.';
      this.update({ phase: 'error', detail: `Browser speech failed (${event.error || 'unknown error'}).${retry}` });
    };
    this.utterance = utterance;
    this.edgeAudioReady = false;
    this.engine = 'browser';
    const browserName = daniel?.name || 'browser default (Daniel unavailable)';
    const extra = this.voiceReady && !this.edgeFailed ? 'Brian will take over at an upcoming segment.'
      : this.state.service === 'connecting' ? 'Brian is connecting; browser speech continues.' : 'Browser speech continues.';
    const failure = this.state.service === 'unavailable' ? `${this.state.detail} ` : '';
    this.update({ phase: 'speaking-browser', detail: this.fixedVoice ? `Using ${browserName}.` : `${failure}Using ${browserName}. ${extra}` });
    this.synth.speak(utterance);
    if (this.part === 0) this.prepareHandoff(generation);
    else this.prepareStreamingNext(generation);
  }

  private prepareHandoff(generation: number) {
    if (this.fixedVoice) return;
    const handoffPart = Math.max(
      this.browserLeadSegments,
      this.part + (this.engine === 'browser' ? 1 : 0),
    );
    if (generation !== this.generation || !this.playbackActive() || !this.voiceReady || this.edgeFailed
      || this.textParts.length <= handoffPart || this.prepared) return;
    this.prepared = { index: handoffPart, result: this.requestAudio(this.textParts[handoffPart]) };
  }

  private async requestAudio(text: string): Promise<RequestResult> {
    const generation = this.generation;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (generation !== this.generation || this.disposed) return { error: new Error('Speech request cancelled.') };
      const controller = new AbortController();
      this.controllers.add(controller);
      const timeout = window.setTimeout(() => controller.abort(), 30_000);
      try {
        const response = await this.fetcher(this.api + '/api/speech', {
          method: 'POST', signal: controller.signal,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.getToken() },
          body: JSON.stringify({ text, voice: PREFERRED_VOICE, rate: 1 }),
        });
        if (response.status === 502 && attempt === 0) continue;
        if (!response.ok) {
          let reason = '';
          try {
            const body = await response.json() as { error?: unknown };
            if (typeof body.error === 'string') reason = `: ${body.error.slice(0, 180)}`;
          } catch { /* the response may be plain text or empty */ }
          return { error: new Error(`HTTP ${response.status}${reason}`), retryable: transientStatus(response.status) };
        }
        return { blob: await response.blob() };
      } catch (error) {
        if (generation !== this.generation || (controller.signal.aborted && !this.controllers.has(controller))) return { error };
        if (controller.signal.aborted && this.state.phase === 'paused') return { error };
        if (attempt === 1) return { error, retryable: true };
      } finally {
        window.clearTimeout(timeout);
        this.controllers.delete(controller);
      }
    }
    return { error: new Error('Speech service did not respond.') };
  }

  private clearAudioSource() {
    this.controllers.forEach(controller => controller.abort());
    this.controllers.clear();
    this.prepared = null;
    if (this.audio) {
      this.audio.onended = this.audio.onerror = null;
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    this.edgeAudioReady = false;
    if (this.objectUrl) this.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
  }

  pause() {
    if (!this.state.messageId || ['idle', 'ended', 'error', 'paused'].includes(this.state.phase)) return;
    this.paused = true;
    if (this.engine === 'edge') this.audio?.pause();
    if (this.engine === 'browser') this.synth?.pause();
    if (this.state.phase === 'loading') {
      this.partRequestId++;
      this.controllers.forEach(controller => controller.abort());
      this.prepared = null;
      this.engine = null;
    }
    this.update({ phase: 'paused', detail: 'Paused.' });
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.maybeReconnect();
    if (this.engine === 'edge' && this.edgeAudioReady && this.audio?.src) {
      const generation = this.generation;
      void this.audio.play().then(() => {
        if (generation !== this.generation) return;
        this.update({ phase: 'speaking-edge', detail: 'Speaking with Brian.' });
      }).catch(() => {
        if (generation !== this.generation) return;
        this.engine = null;
        void this.playPart(generation);
      });
      return;
    }
    if (this.engine === 'browser' && this.utterance) {
      this.synth?.resume();
      this.update({ phase: 'speaking-browser', detail: 'Resumed browser speech.' });
      return;
    }
    void this.playPart(this.generation);
  }

  stop(publish = true) {
    this.generation++;
    this.fixedVoice = undefined;
    this.cancelConnection();
    this.paused = false;
    this.streaming = false;
    this.streamText = '';
    this.streamCursor = 0;
    this.controllers.forEach(controller => controller.abort());
    this.controllers.clear();
    this.prepared = null;
    this.synth?.cancel();
    this.synth?.resume();
    this.clearAudioSource();
    this.utterance = null;
    this.engine = null;
    if (publish) this.update({ messageId: null, phase: 'idle', detail: '' });
  }

  dispose() {
    this.disposed = true;
    this.stop(false);
    this.voiceControllers.forEach(controller => controller.abort());
    this.voiceControllers.clear();
  }
}
