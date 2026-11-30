import type { StreamMetrics } from './types';

/* Report only codec identifiers actually advertised by the HTTP response. */
export const readMp4Codecs = (mime: string): StreamMetrics => {
  const match = /(?:^|;)\s*codecs\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(mime);
  const codecs = (match?.[1] ?? match?.[2] ?? '')
    .split(',')
    .map((value) => value.trim());
  const video = codecs.find((codec) => /^(avc[13]|av01)(\.|$)/i.test(codec));
  const audio = codecs.find((codec) => /^mp4a(\.|$)/i.test(codec));
  return {
    ...(video
      ? { encoding: `${/^av01/i.test(video) ? 'AV1' : 'H.264'} (${video})` }
      : {}),
    ...(audio ? { audioEncoding: audio } : {})
  };
};
