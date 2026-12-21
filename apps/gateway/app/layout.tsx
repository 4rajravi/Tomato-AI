import "./globals.css";
import { Nav } from "@/components/nav";

export const metadata = { title: "Tomato AI Gateway" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Nav />
        {children}
        <footer>
          <span>Tomato AI Gateway</span>
          <a href="https://github.com/4rajravi/Tomato-AI">Source on GitHub</a>
        </footer>
      </body>
    </html>
  );
}
