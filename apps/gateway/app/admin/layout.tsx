import { adminEnabled, isAdmin } from "@/lib/admin-auth";
import { LoginForm } from "@/components/forms";
import { logout } from "./actions";

export const dynamic = "force-dynamic";

/**
 * Guards every admin page: shows a notice when admin is off, the login form when logged out, else the page with a log-out button.
 * @param props.children - The admin page.
 * @returns The page.
 */
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  if (!adminEnabled()) {
    return (
      <main>
        <h1>Admin is switched off</h1>
        <p>Set <code>ADMIN_PASSWORD</code> in the environment to turn on the dashboard and admin pages.</p>
      </main>
    );
  }
  if (!(await isAdmin())) {
    return (
      <main style={{ maxWidth: 420, paddingTop: 96 }}>
        <div className="card" style={{ padding: 28 }}>
          <h1 style={{ fontSize: 22 }}>Admin login</h1>
          <p className="muted small">Enter the admin password to see the dashboard and settings.</p>
          <LoginForm />
        </div>
      </main>
    );
  }
  return (
    <>
      {children}
      <main style={{ paddingTop: 0, paddingBottom: 32 }}>
        <form action={logout} style={{ textAlign: "right" }}>
          <button className="secondary">Log out</button>
        </form>
      </main>
    </>
  );
}
