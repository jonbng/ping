import Link from "next/link";

export default function Home() {
  return (
    <main>
      <svg
        className="mark"
        viewBox="-50 -50 100 100"
        role="img"
        aria-label="Ping logo"
      >
        <path
          d="M-14.75 -27 C7.25 -33 25.25 -19 23.25 3 C22.25 25 5.25 33 -12.75 30 C-32.75 27 -40.75 11 -37.75 -5 C-35.75 -17 -27.75 -24 -14.75 -27Z"
          fill="#f6f5f2"
        />
        <path
          d="M31.25 -19 Q43.25 -1 31.25 17"
          fill="none"
          stroke="#f6f5f2"
          strokeWidth={8.5}
          strokeLinecap="round"
        />
      </svg>
      <h1>Ping</h1>
      <p>
        Hold to talk, and your friend hears you instantly — even on a locked
        phone with the app closed.
      </p>
      <footer>
        <Link href="/privacy">Privacy</Link>
      </footer>
    </main>
  );
}
