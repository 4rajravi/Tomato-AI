import "./globals.css";

export const metadata = { title: "Tomato AI Gateway" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <nav className="top">
          <b>🍅 Tomato AI</b>
          <a href="/">Gateway</a>
          <a href="/admin">Dashboard</a>
          <a href="/admin/teams">Teams</a>
          <a href="/admin/prompts">Prompts &amp; evals</a>
          <a href="/admin/traces">Traces</a>
          <a href="/agent">Refund agent</a>
        </nav>
        {children}
      </body>
    </html>
  );
}
