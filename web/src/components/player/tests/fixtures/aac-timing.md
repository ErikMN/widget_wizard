# AAC timing fixture

`aacDepacketizer.test.mjs` contains two consecutive AAC-LC access units
from a synthetic 440 Hz sine wave generated with FFmpeg 7.1.5.

```sh
ffmpeg -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=0.12' \
  -ac 1 -c:a aac -b:a 32k fixture.m4a

ffprobe -v error -select_streams a:0 \
  -show_entries stream=codec_name,profile,sample_rate,channels,extradata \
  -show_data -of json fixture.m4a
ffprobe -v error -select_streams a:0 \
  -show_entries packet=pts,dts,duration,size,pos,flags -of json fixture.m4a
```

The stream's AudioSpecificConfig is `118856e500`.
The packets at PTS 0 and 1024 each have a duration of 1024 samples.
Read their bytes at the reported file positions with the reported sizes
and encode them as base64. Do not include MP4 metadata or ADTS headers.
The test combines these AUs in one RFC 3640 payload; it does not
assert that a camera uses the same packetization.

See [FFmpeg](https://ffmpeg.org/ffmpeg.html) and
[ffprobe](https://ffmpeg.org/ffprobe.html).
