package expo.modules.walkieservice

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class FrameCodecTest {
  @Test fun roundTripsLargeSeqAndPayload() {
    val payload = ByteArray(640) { (it % 256).toByte() }
    val enc = FrameCodec.encode(AudioFrame(0xFFFFFFFEL, 1234, payload))
    assertEquals(FrameCodec.HEADER + 640, enc.size)
    val dec = FrameCodec.decode(enc)
    assertEquals(0xFFFFFFFEL, dec.seq)
    assertEquals(1234L, dec.captureOffsetMs)
    assertArrayEquals(payload, dec.payload)
  }

  @Test fun matchesServerByteLayout() {
    // Same vector as server/test/protocol.test.ts: "0000000100000002aa"
    val enc = FrameCodec.encode(AudioFrame(1, 2, byteArrayOf(0xAA.toByte())))
    assertEquals("0000000100000002aa", enc.joinToString("") { "%02x".format(it) })
  }

  @Test(expected = IllegalArgumentException::class)
  fun rejectsShortFrames() {
    FrameCodec.decode(ByteArray(7))
  }
}
