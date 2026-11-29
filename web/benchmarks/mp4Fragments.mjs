import { createServer } from 'vite';

const workloads = [
  { name: 'AAC 256 B', bytes: 256, count: 50000, audio: true },
  { name: 'AVC 32 KiB', bytes: 32 * 1024, count: 5000, audio: false },
  { name: 'AVC 256 KiB', bytes: 256 * 1024, count: 1000, audio: false }
];

const server = await createServer({
  configFile: false,
  server: { middlewareMode: true, ws: false, hmr: false }
});
try {
  const { createSampleFragment } = await server.ssrLoadModule(
    '/src/components/player/native/mp4/mp4SampleFragment.ts'
  );
  const { box } = await server.ssrLoadModule(
    '/src/components/player/native/mp4/mp4Boxes.ts'
  );

  const results = [];
  for (const { name, bytes, count, audio } of workloads) {
    const mdat = box('mdat', new Uint8Array(bytes).fill(0x5a));
    const duration = audio ? 1024 : 3000;
    const run = () => {
      let checksum = 0;
      for (let i = 0; i < count; i++) {
        const fragment = createSampleFragment(
          audio ? 2 : 1, i + 1, BigInt(i) * BigInt(duration), duration,
          audio || i % 30 === 0 ? 0x02000000 : 0x01010000,
          mdat, audio ? undefined : [0, 3000, -3000][i % 3]
        );
        checksum += fragment.length + fragment[fragment.length - 1];
      }
      return checksum;
    };

    const expected = run();
    const times = [];
    for (let round = 0; round < 7; round++) {
      const start = performance.now();
      const checksum = run();
      times.push(performance.now() - start);
      if (checksum !== expected) {
        throw new Error('Inconsistent fragment output');
      }
    }
    times.sort((a, b) => a - b);
    const median = times[3];
    results.push({
      workload: name,
      fragments: count,
      medianMs: Number(median.toFixed(2)),
      fragmentsPerSecond: Math.round(count * 1000 / median),
      checksum: expected
    });
  }

  console.log(`Node ${process.version}, V8 ${process.versions.v8}`);
  console.table(results);
} finally {
  await server.close();
}
