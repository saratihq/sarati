import OrganizationSettingsPage from "@/components/OrganizationSettingsPage";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <OrganizationSettingsPage orgId={id} />;
}
