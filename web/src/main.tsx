import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@mobilerun/react/styles.css";
import "./console/console.css";
import "./dot/dot.css";
import { ConsoleApp } from "./console/ConsoleApp";
import { DotApp } from "./dot/DotApp";

function Root() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const on = () => setHash(window.location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  useEffect(() => { document.title = hash === "#/console" ? "AgentRun test console" : "Dot"; }, [hash]);
  if (hash === "#/console") return <div className="console"><ConsoleApp /></div>;
  return <DotApp />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
