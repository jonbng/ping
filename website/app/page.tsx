import Link from "next/link";

const ANDROID_APK = "https://dl.joinping.dk/ping.apk";
const IOS_TESTFLIGHT = "https://testflight.apple.com/join/QWTWRwQ1";

export default function Home() {
  return (
    <main>
      <button
        type="button"
        className="logo"
        aria-label="Ping logo. Hold to ping a friend."
      >
        <span className="logo-stage">
          <svg className="mark you" viewBox="-50 -50 100 100" aria-hidden="true">
            <path
              d="M-14.75 -27 C7.25 -33 25.25 -19 23.25 3 C22.25 25 5.25 33 -12.75 30 C-32.75 27 -40.75 11 -37.75 -5 C-35.75 -17 -27.75 -24 -14.75 -27Z"
              fill="#f6f5f2"
            />
          </svg>
          <svg className="mark friend" viewBox="-50 -50 100 100" aria-hidden="true">
            <g transform="scale(0.78)">
              <path
                d="M-14.75 -27 C7.25 -33 25.25 -19 23.25 3 C22.25 25 5.25 33 -12.75 30 C-32.75 27 -40.75 11 -37.75 -5 C-35.75 -17 -27.75 -24 -14.75 -27Z"
                fill="#ff6b4a"
              />
            </g>
          </svg>
          <svg className="mark arc" viewBox="-50 -50 100 100" aria-hidden="true">
            <path
              d="M31.25 -19 Q43.25 -1 31.25 17"
              fill="none"
              stroke="#f6f5f2"
              strokeWidth={8.5}
              strokeLinecap="round"
            />
          </svg>
        </span>
      </button>
      <h1>Ping</h1>
      <p>
        Hold to talk, and your friend hears you instantly.
      </p>
      <nav className="downloads" aria-label="Get Ping">
        <a href={ANDROID_APK}>Android</a>
        <a href={IOS_TESTFLIGHT}>iOS</a>
      </nav>
      <section className="phones" aria-label="Ping on a phone">
        <div className="phone">
          <img
            src="/friends.jpg"
            alt="Ping on a phone, with friends Johannes and Yanqi as blobs."
            width={919}
            height={2048}
          />
        </div>
        <div className="phone">
          <img
            src="/message.jpg"
            alt="A voice message transcribed as: Hello. Can you hear me?"
            width={919}
            height={2048}
          />
        </div>
      </section>
      <footer>
        <Link href="/privacy">Privacy</Link>
      </footer>
    </main>
  );
}
