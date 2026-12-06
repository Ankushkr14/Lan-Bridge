import { Brand } from './Brand'
import ThemeToggle, { type Theme } from './ThemeToggle'
import './HomePage.css'

type VisitorCountStatus = 'loading' | 'ready' | 'setup' | 'unavailable'

interface HomePageProps {
  visitorCount: number | null
  visitorCountStatus: VisitorCountStatus
  theme: Theme
  onToggleTheme: () => void
  onStartSharing: () => void
}

function HomePage({
  visitorCount,
  visitorCountStatus,
  theme,
  onToggleTheme,
  onStartSharing,
}: HomePageProps) {
  return (
    <main className="home-page" id="home">
      <header className="home-header">
        <Brand />
        <nav className="home-nav" aria-label="Main navigation">
          <a className="home-nav-active" href="#home" aria-current="page">Home</a>
          <a href="#how-it-works">How it works</a>
          <a href="#why-lan-bridge">Why LAN Bridge</a>
        </nav>
        <div className="home-header-actions">
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          <button className="home-nav-cta" type="button" onClick={onStartSharing}>
            Start sharing <span aria-hidden="true">→</span>
          </button>
        </div>
      </header>

      <section className="home-hero" aria-labelledby="home-title">
        <div className="home-hero-copy">
          <div className="home-kicker">
            <span className="home-kicker-dot" />
            Private file sharing, made simple
          </div>
          <h1 id="home-title">
            Move files between devices.
            <span>Not through a cloud.</span>
          </h1>
          <p className="home-hero-description">
            Send photos, videos, and documents straight from one device to another.
            No account, no uploads, no complicated setup.
          </p>
          <div className="home-hero-actions">
            <button className="home-primary-button" type="button" onClick={onStartSharing}>
              Start sharing <span aria-hidden="true">→</span>
            </button>
            <a className="home-secondary-link" href="#how-it-works">
              See how it works <span aria-hidden="true">↓</span>
            </a>
          </div>
          <div className="home-assurances" aria-label="Privacy highlights">
            <span><span aria-hidden="true">✓</span> Files stay between your devices</span>
            <span><span aria-hidden="true">✓</span> Works in your browser</span>
          </div>
        </div>

        <div
          className="transfer-illustration"
          role="img"
          aria-label="Illustration of a file moving between two connected devices"
        >
          <div className="illustration-glow" />
          <div className="illustration-device illustration-laptop">
            <div className="illustration-window">
              <span className="illustration-window-dots"><i /><i /><i /></span>
              <div className="illustration-file">
                <span className="illustration-file-icon">JPG</span>
                <span><strong>weekend.jpg</strong><small>4.8 MB</small></span>
                <span className="illustration-check">✓</span>
              </div>
              <div className="illustration-file illustration-file-muted">
                <span className="illustration-file-icon illustration-file-blue">PDF</span>
                <span><strong>notes.pdf</strong><small>820 KB</small></span>
              </div>
            </div>
            <div className="illustration-laptop-base" />
            <span className="illustration-device-label">YOUR LAPTOP</span>
          </div>
          <div className="illustration-connection" aria-hidden="true">
            <span className="illustration-connection-line" />
            <span className="illustration-transfer-icon">↗</span>
            <span className="illustration-connection-dot" />
          </div>
          <div className="illustration-device illustration-phone">
            <div className="illustration-phone-screen">
              <span className="illustration-phone-camera" />
              <span className="illustration-phone-photo" />
              <strong>File received</strong>
              <small>weekend.jpg</small>
              <span className="illustration-phone-check">✓</span>
            </div>
            <span className="illustration-device-label">YOUR PHONE</span>
          </div>
          <div className="illustration-direct-pill">
            <span /> Direct device-to-device
          </div>
        </div>
      </section>

      <section className="home-how section-anchor" id="how-it-works" aria-labelledby="how-title">
        <div className="home-section-heading">
          <p className="home-eyebrow">THREE QUICK STEPS</p>
          <h2 id="how-title">From here to there in seconds.</h2>
          <p>No accounts to create. Just connect both devices and send.</p>
        </div>
        <div className="home-steps">
          <article className="home-step">
            <span className="home-step-number">01</span>
            <span className="home-step-icon" aria-hidden="true">+</span>
            <h3>Create a room</h3>
            <p>On the first device, tap <strong>Create room</strong> to get a private 6-digit code.</p>
          </article>
          <article className="home-step">
            <span className="home-step-number">02</span>
            <span className="home-step-icon home-step-icon-blue" aria-hidden="true">↔</span>
            <h3>Connect the other device</h3>
            <p>Open LAN Bridge there and enter the code—or scan the QR code.</p>
          </article>
          <article className="home-step">
            <span className="home-step-number">03</span>
            <span className="home-step-icon home-step-icon-gold" aria-hidden="true">↑</span>
            <h3>Choose files and send</h3>
            <p>Select files or a folder. The receiving device chooses whether to accept them.</p>
          </article>
        </div>
      </section>

      <section className="home-why section-anchor" id="why-lan-bridge" aria-labelledby="why-title">
        <div className="home-why-copy">
          <p className="home-eyebrow">MADE FOR YOUR DEVICES</p>
          <h2 id="why-title">Your files are yours.<br />Keep them that way.</h2>
          <p>
            LAN Bridge uses a secure peer-to-peer connection to move files between
            browsers. We help your devices find each other; we don’t store your files.
          </p>
          <button className="home-primary-button" type="button" onClick={onStartSharing}>
            Try it now <span aria-hidden="true">→</span>
          </button>
        </div>
        <div className="home-feature-list">
          <article>
            <span className="home-feature-icon" aria-hidden="true">↗</span>
            <div><h3>Direct by design</h3><p>Files move between connected devices, not through a file-storage account.</p></div>
          </article>
          <article>
            <span className="home-feature-icon home-feature-icon-blue" aria-hidden="true">▣</span>
            <div><h3>More than files</h3><p>Share a clipboard snippet or mirror a screen when your devices are connected.</p></div>
          </article>
          <article>
            <span className="home-feature-icon home-feature-icon-gold" aria-hidden="true">⌁</span>
            <div><h3>One simple code</h3><p>Pair with a short code or QR. No installs or account setup.</p></div>
          </article>
        </div>
      </section>

      <section className="home-final-cta">
        <div>
          <p className="home-eyebrow">READY WHEN YOU ARE</p>
          <h2>Send something over.</h2>
          <p>Open LAN Bridge on two devices and you’re ready to go.</p>
        </div>
        <button className="home-primary-button" type="button" onClick={onStartSharing}>
          Start sharing <span aria-hidden="true">→</span>
        </button>
      </section>

      <footer className="home-footer">
        <Brand />
        <span>Private, peer-to-peer sharing.</span>
        <div
          className={`home-footer-visitors footer-visitors-${visitorCountStatus}`}
          title="Counts unique browsers. Clearing browser storage may count as a new visitor."
          aria-live="polite"
        >
          <span className="footer-visitors-dot" aria-hidden="true" />
          <span>Visitors</span>
          <strong>
            {visitorCountStatus === 'ready'
              ? visitorCount?.toLocaleString()
              : visitorCountStatus === 'loading' ? '…' : '—'}
          </strong>
        </div>
      </footer>
    </main>
  )
}

export default HomePage
