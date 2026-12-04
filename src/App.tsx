import { lazy, Suspense, type ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router";
import { IS_OPEN_SOURCE } from "@contracts/edition";
import AuthLayout from "@/components/AuthLayout";
import Home from "@/pages/Home";
import Login from "@/pages/Login";
import NotFound from "@/pages/NotFound";

const JournalPage = lazy(() => import("@/pages/Journal"));
const BacktestPage = lazy(() => import("@/pages/Backtest"));
const FactorsPage = lazy(() => import("@/pages/Factors"));
const DataPage = lazy(() => import("@/pages/Data"));
const SettingsPage = lazy(() => import("@/pages/Settings"));
const RulesPage = lazy(() => import("@/pages/Rules"));

const shell = (node: ReactNode) => <AuthLayout>{node}</AuthLayout>;
const blocked = () => <Navigate to="/" replace />;

export default function App() {
  return <Suspense fallback={<div className="mono flex min-h-[50vh] items-center justify-center text-xs" style={{ color: "var(--p-gold)" }}>LOADING…</div>}><Routes>
    <Route path="/" element={shell(<Home />)} />
    <Route path="/journal" element={shell(<JournalPage />)} />
    <Route path="/settings" element={shell(<SettingsPage />)} />
    <Route path="/backtest" element={IS_OPEN_SOURCE ? blocked() : shell(<BacktestPage />)} />
    <Route path="/backtest/:runId" element={IS_OPEN_SOURCE ? blocked() : shell(<BacktestPage />)} />
    <Route path="/factors" element={IS_OPEN_SOURCE ? blocked() : shell(<FactorsPage />)} />
    <Route path="/data" element={IS_OPEN_SOURCE ? blocked() : shell(<DataPage />)} />
    <Route path="/rules" element={IS_OPEN_SOURCE ? blocked() : shell(<RulesPage />)} />
    <Route path="/login" element={<Login />} />
    <Route path="*" element={<NotFound />} />
  </Routes></Suspense>;
}
