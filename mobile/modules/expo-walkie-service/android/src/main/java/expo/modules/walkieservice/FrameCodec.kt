package expo.modules.walkieservice

import java.nio.ByteBuffer
import java.nio.ByteOrder

/** One audio frame on the wire. seq/captureOffsetMs are u32 on the wire, held as Long here. */
class AudioFrame(val seq: Long, val captureOffsetMs: Long, val payload: ByteArray)

/** Mirrors server/src/protocol.ts: [u32 BE seq][u32 BE captureOffsetMs][payload]. */
object FrameCodec {
  const val HEADER = 8

  fun encode(f: AudioFrame): ByteArray {
    val b = ByteBuffer.allocate(HEADER + f.payload.size).order(ByteOrder.BIG_ENDIAN)
    b.putInt((f.seq and 0xFFFFFFFFL).toInt())
    b.putInt((f.captureOffsetMs and 0xFFFFFFFFL).toInt())
    b.put(f.payload)
    return b.array()
  }

  fun decode(bytes: ByteArray): AudioFrame {
    require(bytes.size >= HEADER) { "frame too short: ${bytes.size} bytes" }
    val b = ByteBuffer.wrap(bytes).order(ByteOrder.BIG_ENDIAN)
    val seq = b.int.toLong() and 0xFFFFFFFFL
    val offset = b.int.toLong() and 0xFFFFFFFFL
    return AudioFrame(seq, offset, bytes.copyOfRange(HEADER, bytes.size))
  }

  /** A live frame on the /ctl socket: [u32 BE stream][frame] (live talk over the control socket, §6.2). */
  const val STREAM_PREFIX = 4

  fun encodeStream(stream: Long, f: AudioFrame): ByteArray {
    val b = ByteBuffer.allocate(STREAM_PREFIX + HEADER + f.payload.size).order(ByteOrder.BIG_ENDIAN)
    b.putInt((stream and 0xFFFFFFFFL).toInt())
    b.putInt((f.seq and 0xFFFFFFFFL).toInt())
    b.putInt((f.captureOffsetMs and 0xFFFFFFFFL).toInt())
    b.put(f.payload)
    return b.array()
  }

  fun decodeStream(bytes: ByteArray): StreamFrame {
    require(bytes.size >= STREAM_PREFIX + HEADER) { "stream frame too short: ${bytes.size} bytes" }
    val b = ByteBuffer.wrap(bytes).order(ByteOrder.BIG_ENDIAN)
    val stream = b.int.toLong() and 0xFFFFFFFFL
    return StreamFrame(stream, decode(bytes.copyOfRange(STREAM_PREFIX, bytes.size)))
  }
}

class StreamFrame(val stream: Long, val frame: AudioFrame)
