import { ReactNode } from 'react';
import { Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { isSetupComplete } from './services/local-storage';
import { HouseholdDataProvider } from './data/HouseholdDataProvider';
import { LadenProvider } from './data/LadenProvider';
import Header from './components/Header';
import SetupPage from './pages/SetupPage';
import SchedulePage from './pages/SchedulePage';
import HomePage from './pages/HomePage';
import SettingsPage from './pages/SettingsPage';
import PlanPage from './pages/PlanPage';

/** The prototype's frame: a centred column of at most 480 px, full width on phones (spec 007 FR-001) */
function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans">
      <div className="w-full max-w-[480px] mx-auto min-h-screen bg-slate-50 dark:bg-slate-900 flex flex-col shadow-xl sm:border-x sm:border-slate-200/80 dark:sm:border-slate-800">
        {children}
      </div>
    </div>
  );
}

/**
 * Every screen except first start: needs the household key and device name, shares one copy of plan and link
 * between the header and the page (spec 007 contracts/ui-routes.md)
 */
function HouseholdShell() {
  if (!isSetupComplete()) return <Navigate to="/setup" replace />;
  return (
    <HouseholdDataProvider>
      <LadenProvider>
        <Header />
        <main className="flex-1 pb-24 safe-bottom">
          <Outlet />
        </main>
      </LadenProvider>
    </HouseholdDataProvider>
  );
}

export default function App() {
  return (
    <Frame>
      <Routes>
        <Route path="/setup" element={<SetupPage />} />
        <Route path="/install" element={<Navigate to="/setup" replace />} />
        <Route path="/unsupported" element={<Navigate to="/setup" replace />} />
        {/* Spec 001 confirm links (old notifications) now land on the plan page */}
        <Route path="/confirm" element={<Navigate to="/plan" replace />} />
        <Route element={<HouseholdShell />}>
          <Route path="/" element={<HomePage />} />
          <Route path="/plan" element={<PlanPage />} />
          <Route path="/schedule" element={<SchedulePage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/zonneplan" element={<SettingsPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Frame>
  );
}
