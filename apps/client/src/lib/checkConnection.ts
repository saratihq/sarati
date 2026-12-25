import * as api from "@/api/client";

/** Tests a connection. An app that says whose account it is has answered too, so that settles a test which could ask nothing; `again` asks for the account anew, and of a working one as well. */
export async function checkConnection(
  id: string,
  again = false,
): Promise<api.ConnectionTestResult & { named: api.ConnectionAccount | null }> {
  const result = await api.testConnection(id);
  // Health is not identity: a valid token on the WRONG workspace passes every check.
  if (!result.unchecked && !(again && result.ok)) return { ...result, named: null };
  const named = await api.connectionAccount(id, again).catch(() => null);
  return named?.account ? { ...result, ok: true, unchecked: undefined, named } : { ...result, named };
}
