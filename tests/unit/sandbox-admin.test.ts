import { expect, test } from "vitest";
import {
  accountPageSchema, candidateSchema, externalAccountApi, externalRolesSchema, personSchema, profileSchema, projectMemberSchema,
} from "../../src/contracts/external-account.js";
import { SandboxAdmin } from "../../src/sandbox/admin/SandboxAdmin.js";
import { sandboxProjectKey } from "../../src/sandbox/project.js";
import { savedMembershipSchema, versionHeaders } from "../../src/ui/external/account-api.js";

test("the sandbox shares the demo admin identity across Home, Profile and People", async () => {
  const sandbox = new SandboxAdmin();
  const identity = { name: "Helpra", email: "example@helpra.app" };
  expect(sandbox.getHome()).toMatchObject(identity);
  const profile = await sandbox.request(externalAccountApi.me, profileSchema);
  expect(profile).toMatchObject({ ...identity, globalRole: "Admin" });
  const { items } = await sandbox.request(externalAccountApi.admin + "/users", accountPageSchema(personSchema));
  expect(items.find(person => person.id === profile.id)).toMatchObject(identity);
});

test.each([
  ["en", "Design team", "Development team", "Client team"],
  ["ru", "Команда дизайна", "Команда разработки", "Команда клиента"],
] as const)("the demo directory and project access use %s team labels", async (language, design, development, client) => {
  const request = new SandboxAdmin().requestFor(language);
  const prefix = externalAccountApi.admin;
  const project = `${prefix}/projects/${sandboxProjectKey}`;
  const people = await request(prefix + "/users", accountPageSchema(personSchema));
  const members = await request(project + "/members", accountPageSchema(projectMemberSchema));
  const candidates = await request(project + "/candidates?q=" + encodeURIComponent(client), accountPageSchema(candidateSchema));
  expect(people.items.map(person => person.name)).toEqual(["Helpra", design, development, client]);
  expect(members.items.map(person => person.name)).toEqual([design, development]);
  expect(candidates.items.map(person => person.name)).toEqual([client]);
});

test("demo membership writes respect versions and role usage inside a single sandbox instance", async () => {
  const sandbox = new SandboxAdmin();
  const { admin } = externalAccountApi;
  const roles = admin + "/roles";
  const members = `${admin}/projects/${sandboxProjectKey}/members`;
  const projectMembers = accountPageSchema(projectMemberSchema);
  const roleId = "demo-reviewer";
  await sandbox.request(roles, externalRolesSchema, { method: "POST", body: {
    roleId, name: "Demo reviewer", permissions: ["comments.read"],
  } });
  const { items } = await sandbox.request(members, projectMembers);
  const member = items[0];
  if (!member) throw new Error("Expected a seeded project member");
  const body = { overrideRole: roleId };
  const input = { method: "PUT", headers: versionHeaders(member.version), body } as const;
  await expect(sandbox.request(members + "/" + member.id, savedMembershipSchema, input)).resolves.toMatchObject({
    version: member.version + 1, memberCount: 2,
  });
  await expect(sandbox.request(members + "/" + member.id, savedMembershipSchema, {
    ...input, body: { overrideRole: null },
  })).rejects.toMatchObject({ code: "account_conflict" });
  const listed = await sandbox.request(members, projectMembers);
  expect(listed.items[0]?.overrideRole).toBe(roleId);
  await expect(sandbox.request(roles + "/" + roleId, externalRolesSchema, {
    method: "DELETE", headers: versionHeaders(1),
  })).rejects.toMatchObject({ code: "role_conflict" });
  const freshSandbox = new SandboxAdmin();
  expect((await freshSandbox.request(roles, externalRolesSchema)).roles.some(role => role.roleId === roleId)).toBe(false);
});
