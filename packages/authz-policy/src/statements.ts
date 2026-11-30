/** Maps resources to permitted actions. */
export type Statement = Record<string, readonly string[]>;

/** Extracts resource keys from a statement. */
export type ResourceOf<T extends Statement> = keyof T & string;

/** Extracts valid actions for a given resource. */
export type ActionsOf<
  T extends Statement,
  R extends ResourceOf<T>,
> = T[R][number];

export type PermissionsOf<T extends Statement> = {
  [R in ResourceOf<T>]?: readonly ActionsOf<T, R>[];
};

/** Role definition and its granted permissions. */
export type RoleDefinition<T extends Statement> = {
  name: string;
  description: string;
  permissions: PermissionsOf<T>;
};
