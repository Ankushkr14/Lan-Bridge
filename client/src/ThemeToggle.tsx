export type Theme = 'light' | 'dark'

interface ThemeToggleProps {
  theme: Theme
  onToggle: () => void
}

function ThemeToggle({ theme, onToggle }: ThemeToggleProps) {
  const nextTheme = theme === 'light' ? 'dark' : 'light'

  return (
    <button
      className="theme-toggle"
      type="button"
      onClick={onToggle}
      aria-label={`Switch to ${nextTheme} mode`}
      aria-pressed={theme === 'dark'}
      title={`Switch to ${nextTheme} mode`}
    >
      {theme === 'light' ? (
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none">
          <path d="M16.4 12.3A6.8 6.8 0 0 1 7.7 3.6a6.8 6.8 0 1 0 8.7 8.7Z" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none">
          <circle cx="10" cy="10" r="3.1" stroke="currentColor" strokeWidth="1.6" />
          <path d="M10 2.5v1.3m0 12.4v1.3m7.5-7.5h-1.3M3.8 10H2.5m12.8-5.3-.9.9M5.6 14.4l-.9.9m10.6 0-.9-.9m-8.8-8.8-.9-.9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      )}
      <span className="theme-toggle-label">{nextTheme === 'dark' ? 'Dark mode' : 'Light mode'}</span>
    </button>
  )
}

export default ThemeToggle