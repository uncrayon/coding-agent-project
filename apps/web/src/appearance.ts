export const appearance = AlethioAppearance;
export type Appearance = ReturnType<typeof appearance.current>;
export type AppearanceChange = Parameters<typeof appearance.change>[0];
