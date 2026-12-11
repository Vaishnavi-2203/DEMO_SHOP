export function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Environment variable ${name} is not set`);
  return value;
}

export const credentials = {
  user: () => env('DEMO_USER'),
  password: () => env('DEMO_PASSWORD'),
};
