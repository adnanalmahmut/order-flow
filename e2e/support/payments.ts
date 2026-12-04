// Plays the payment provider in the local sandbox: captures the simulated
// payment of an order through the simulator's control API.
const SIMULATOR = process.env.E2E_PAYMENT_SIMULATOR ?? 'http://localhost:4195';

export async function captureSimulatedPayment(
  checkoutId: string,
): Promise<void> {
  const response = await fetch(
    `${SIMULATOR}/control/intents/capture-by-correlation`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ checkoutId }),
    },
  );
  if (!response.ok)
    throw new Error(
      `Simulator capture failed: ${response.status} ${await response.text()}`,
    );
}
