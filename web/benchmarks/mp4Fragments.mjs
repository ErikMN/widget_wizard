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
  const { createAvcMediaSegment } = await server.ssrLoadModule(
    '/src/components/player/native/mp4/avcMediaSegment.ts'
  );
  const { createAacMediaSegment } = await server.ssrLoadModule(
    '/src/components/player/native/mp4/aacMediaSegment.ts'
  );

  const results = [];
  for (const { name, bytes, count, audio } of workloads) {
    let generate;
    if (audio) {
      const unit = {
        data: new Uint8Array(bytes).fill(0x5a),
        duration: 1024
      };
      generate = (i) => createAacMediaSegment(unit, i + 1, BigInt(i) * 1024n);
    } else {
      const nalUnits = Array.from({ length: 4 }, () => {
        const nal = new Uint8Array(bytes / 4).fill(0x5a);
        nal[0] = 0x41;
        return nal;
      });
      const samples = [0, 3000, -3000].map((compositionOffset) => ({
        unit: { isIdr: false, nalUnits },
        decodeTimestamp: 90000,
        presentationTimestamp: 90000 + compositionOffset,
        compositionOffset,
        duration: 3000
      }));
      generate = (i) =>
        createAvcMediaSegment(samples[i % samples.length], i + 1, 0);
    }

    const run = () => {
      let checksum = 0;
      for (let i = 0; i < count; i++) {
        const fragment = generate(i);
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
      fragmentsPerSecond: Math.round((count * 1000) / median),
      checksum: expected
    });
  }

  console.log(`Node ${process.version}, V8 ${process.versions.v8}`);
  console.table(results);
} finally {
  await server.close();
}
