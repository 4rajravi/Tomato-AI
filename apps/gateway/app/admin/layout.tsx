import { adminEnabled, isAdmin } from "@/lib/admin-auth";
import { LoginForm } from "@/components/forms";
import { logout } from "./actions";

export const dynamic = "force-dynamic";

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
      <main>
        <h1>Admin login</h1>
        <LoginForm />
      </main>
    );
  }
  return (
    <>
      {children}
      <main style={{ paddingTop: 0 }}>
        <form action={logout}>
          <button className="secondary">Log out</button>
        </form>
      </main>
    </>
  );
}
