/* Count bytes consumed by the client, not encoded video bitrate.
 * Rates use elapsed wall time and are measured when the panel samples.
 */
export const createReceiveMetrics = (now = () => performance.now()) => {
  let receivedBytes = 0;
  let previous: { time: number; bytes: number } | undefined;

  const add = (bytes: number) => {
    receivedBytes += bytes;
  };

  const read = () => {
    const time = now();
    const receiveRate =
      previous && time > previous.time
        ? ((receivedBytes - previous.bytes) * 8000) / (time - previous.time)
        : undefined;
    previous = { time, bytes: receivedBytes };
    return { receivedBytes, receiveRate };
  };

  return { add, read };
};
