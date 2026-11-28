import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { AlarmsClient } from "@/components/alarms/alarms-client";
import { loadUserAlarmConfig, loadUserAlarms } from "@/lib/price-alarms";

export const dynamic = "force-dynamic";

export default async function AlarmsPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  const [alarms, config] = await Promise.all([
    loadUserAlarms(user.id),
    loadUserAlarmConfig(user.id),
  ]);

  return <AlarmsClient initialAlarms={alarms} initialConfig={config} />;
}
