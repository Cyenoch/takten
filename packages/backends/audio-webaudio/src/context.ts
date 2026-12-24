/** What sounds need of an AudioContext. What a host lacks is left out, and `supports` tells. */
export interface EffectsContext {
  readonly sampleRate?: number;
  createPanner?(): PannerNode;
  readonly currentTime: number;
  readonly state: string;
  readonly destination: AudioNode;
  createGain(): GainNode;
  createBufferSource(): AudioBufferSourceNode;
  createStereoPanner?(): StereoPannerNode;
  createDynamicsCompressor?(): DynamicsCompressorNode;
  createBiquadFilter?(): BiquadFilterNode;
  createDelay?(maxSeconds: number): DelayNode;
  createChannelSplitter?(outputs: number): ChannelSplitterNode;
  createChannelMerger?(inputs: number): ChannelMergerNode;
  decodeAudioData(data: ArrayBuffer): Promise<AudioBuffer>;
}
