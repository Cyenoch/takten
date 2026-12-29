/** The parts of Web Audio the effects use, for tests; `onended` is called by hand. */
export class FakeContext {
  state = "suspended";
  currentTime = 0;
  readonly destination = {};
  readonly sources: FakeSource[] = [];
  readonly gains: FakeNode[] = [];
  /** Frames of every decoded buffer; mono. */
  frames = 1;
  /** Seconds of every decoded buffer, whatever its frames. */
  duration = 1;
  decodes = 0;
  readonly decodeAudioData = async () => {
    this.decodes++;
    return { length: this.frames, numberOfChannels: 1, duration: this.duration };
  };
  readonly resume = async () => void (this.state = "running");
  readonly suspend = async () => void (this.state = "suspended");
  readonly close = async () => void (this.state = "closed");
  readonly createGain = (): FakeNode & { context: FakeContext } => {
    const node = Object.assign(fakeNode(), { context: this });
    this.gains.push(node);
    return node;
  };
  readonly createStereoPanner = () => fakeNode();
  readonly createDynamicsCompressor = () => fakeNode();
  createBufferSource() {
    const source: FakeSource = {
      ...fakeNode(),
      startAt: undefined,
      stopAt: undefined,
      start() {},
      stop() {},
    };
    source.start = (when, from, duration) => {
      source.startAt = when;
      source.played = { from, duration };
    };
    source.stop = (at: number) => void (source.stopAt = at);
    this.sources.push(source);
    return source;
  }
}

export type FakeNode = ReturnType<typeof fakeNode>;

export interface FakeSource extends FakeNode {
  startAt: number | undefined;
  stopAt: number | undefined;
  loop?: boolean;
  loopStart?: number;
  loopEnd?: number;
  played?: { readonly from: number | undefined; readonly duration: number | undefined };
  onended?: () => void;
  start(when?: number, from?: number, duration?: number): void;
  stop(at: number): void;
}

/** Browsers throw as well. */
function checkTime(at: number): void {
  if (!(at >= 0)) throw new RangeError(`time must be 0 or later, got ${at}`);
}

function fakeParam() {
  const moves: { value: number; at: number }[] = [];
  const ramp = (value: number, at: number) => {
    checkTime(at);
    moves.push({ value, at });
  };
  return {
    value: 0,
    moves,
    cancelScheduledValues() {},
    setValueAtTime: (_value: number, at: number) => checkTime(at),
    linearRampToValueAtTime: ramp,
    exponentialRampToValueAtTime: ramp,
  };
}

export function fakeNode() {
  const node = {
    connected: false,
    targets: new Set<unknown>(),
    gain: fakeParam(),
    pan: fakeParam(),
    playbackRate: fakeParam(),
    threshold: fakeParam(),
    knee: fakeParam(),
    ratio: fakeParam(),
    attack: fakeParam(),
    release: fakeParam(),
    connect: <T>(to: T): T => {
      node.targets.add(to);
      node.connected = true;
      return to;
    },
    disconnect() {
      node.targets.clear();
      node.connected = false;
    },
  };
  return node;
}
