# H.264 timing fixtures

`h264StreamTiming.test.mjs` contains eight access units from each of two
small MP4 files generated with FFmpeg 7.1.5 and libx264.
The files contain only synthetic solid-colour pictures.
The first uses irregular presentation intervals with B-frames, no HRD,
and a reordering bound of two.
The second uses a fixed frame cadence with NAL HRD and picture timing SEI.
The tests preserve the original parameter sets and slice data.

## Reproduce

Run these commands using an FFmpeg build with libx264:

```sh
ffmpeg -f lavfi -i 'color=red:s=32x32:r=25:d=0.8' \
  -vf "select='eq(n,0)+eq(n,1)+eq(n,3)+eq(n,4)+eq(n,7)+eq(n,8)+eq(n,11)+eq(n,12)'" \
  -fps_mode vfr -c:v libx264 -preset medium -profile:v high \
  -x264-params 'bframes=2:b-adapt=0:keyint=100:min-keyint=100:scenecut=0:repeat-headers=1:aud=1' \
  -video_track_timescale 90000 vfr.mp4

ffmpeg -f lavfi -i 'color=blue:s=32x32:r=25:d=0.32' \
  -c:v libx264 -preset medium -profile:v high -b:v 100k -maxrate 100k -bufsize 100k \
  -x264-params 'nal-hrd=vbr:force-cfr=1:pic-struct=1:bframes=2:b-adapt=0:keyint=100:min-keyint=100:scenecut=0:repeat-headers=1:aud=1' \
  -video_track_timescale 90000 hrd.mp4

ffprobe -v error -select_streams v:0 \
  -show_entries packet=pts,dts,duration,size,pos,flags -of json vfr.mp4
ffprobe -v error -select_streams v:0 \
  -show_entries packet=pts,dts,duration,size,pos,flags -of json hrd.mp4
```

Each packet contains an access unit in decoding order.
Read its bytes at `pos` with length `size`, and split the four-byte
big-endian NAL lengths to obtain the individual NAL units.
Encode those NAL bytes in base64 without their length prefixes.
Omit only the unregistered user-data SEI NALs (payload type 5), which
contain encoder version and settings rather than timing information.
Keep the buffering period and picture timing messages.
Use packet PTS as RTP timestamps, and the HRD file's DTS as the
reference decode times.
The variable-rate playback schedule intentionally does not recover the
encoder's DTS; its durations come from consecutive PTS in display order.
The final picture duration is 3600 ticks in both generated files.

Use `ffmpeg -i hrd.mp4 -c copy -bsf:v trace_headers -f null -` to inspect
the HRD delay fields independently.
See the [FFmpeg documentation](https://ffmpeg.org/ffmpeg.html) and
[ffprobe documentation](https://ffmpeg.org/ffprobe.html).
