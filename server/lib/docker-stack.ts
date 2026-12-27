export interface DockerStack {
  kind: "compose" | "swarm";
  name: string;
}

export function parseDockerStack(kind: unknown, name: unknown): DockerStack | undefined {
  if ((kind !== "compose" && kind !== "swarm") || typeof name !== "string" ||
      name.length > 120 || !/^[A-Za-z0-9]/.test(name) || /[^A-Za-z0-9_.-]/.test(name)) {
    return undefined;
  }
  return { kind, name };
}

// Keep stored values paired and use the same name bounds as the Docker parser.
export const DOCKER_STACK_CHECK_SQL = `
  (stackKind IS NULL AND stackName IS NULL) OR (
    stackKind IS NOT NULL AND stackKind IN ('compose', 'swarm')
    AND typeof(stackName) = 'text' AND length(stackName) BETWEEN 1 AND 120
    AND stackName GLOB '[A-Za-z0-9]*' AND stackName NOT GLOB '*[^A-Za-z0-9_.-]*'
    AND instr(stackName, char(0)) = 0
  )
`;
