import { useState } from "react";
import { AutomationScreen, Options } from "@/components/automation/controls";
import { Routines } from "@/components/automation/routines";
import { Followups, Defaults } from "@/components/automation/followups";

export default function Automation() {
  return <AutomationScreen>{(ws, admin) => <Home ws={ws} admin={admin} />}</AutomationScreen>;
}

function Home({ ws, admin }: { ws: string; admin: boolean }) {
  const [tab, setTab] = useState("routines");
  return (
    <>
      <Options values={["routines", "followups", "defaults"]} selected={tab} onSelect={setTab} />
      {tab === "routines" && <Routines ws={ws} />}
      {tab === "followups" && <Followups ws={ws} />}
      {tab === "defaults" && <Defaults ws={ws} admin={admin} />}
    </>
  );
}
