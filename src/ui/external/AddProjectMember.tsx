import { Input, Selectable } from "@helpra/ui/primitives";
import { useEffect, useId, useState } from "react";
import { accountPageSchema, candidateSchema } from "../../contracts/external-account.js";
import { AccountDialog, AccountField, AccountLoader, AccountPager, Avatar } from "./AccountControls.js";
import { adminApi, savedMembershipSchema, useAccountRequest } from "./account-api.js";
import { useAccountText } from "./account-copy.js";
import { useAccountResource } from "./account-resource.js";
import { saveProjectMembership } from "./project-membership-action.js";

const candidatesPage = accountPageSchema(candidateSchema);

export function AddProjectMember({ projectKey, available, csrf, refresh, onRecover, onClose, onSaved }: {
  projectKey: string; available: boolean; csrf: string; refresh: number;
  onRecover: () => void | Promise<void>; onClose: () => void; onSaved: (memberCount: number) => void;
}) {
  const text = useAccountText();
  const request = useAccountRequest();
  const dialogId = useId();
  const [offset, setOffset] = useState(0);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState("");
  const params = new URLSearchParams({ q: query, offset: String(offset) });
  const path = `${adminApi}/projects/${projectKey}`;
  const candidatesPath = `${path}/candidates?${params}`;
  // Each dialog and recovery uses its own candidate snapshots, including cached search pages.
  const state = useAccountResource(available ? candidatesPath : undefined, candidatesPage, 0, { cacheKey: `${dialogId}:${refresh}:${candidatesPath}` });
  const selected = state.data?.items.some(person => person.id === chosen);
  const canAdd = available && selected === true && !state.failure;

  useEffect(() => {
    if (chosen && selected === false && !state.failure) setChosen("");
  }, [chosen, selected, state.failure]);

  async function add() {
    if (!canAdd) return;
    const { memberCount } = await saveProjectMembership(() => request(`${path}/members/${chosen}`, savedMembershipSchema, {
      csrf, method: "PUT", headers: { "If-None-Match": "*" }, body: { overrideRole: null },
    }), onRecover);
    onSaved(memberCount);
    onClose();
  }

  return <AccountDialog title={text("addMember")} actionLabel={text("add")} disabled={!canAdd} onClose={onClose} onSubmit={add}>
    {available && <>
      <AccountField label={text("memberSearch")}><Input containerClassName="design-inline-field" type="search" value={query} maxLength={128} data-dialog-autofocus=""
        onChange={event => { setQuery(event.currentTarget.value); setOffset(0); setChosen(""); }} /></AccountField>
      {!state.data ? <AccountLoader failure={state.failure} /> : <>
        <div role="radiogroup" aria-label={text("people")} className="account-candidates">
          {state.data.items.map(person => <Selectable as="label" variant="block" selected={person.id === chosen} key={person.id}>
            <input type="radio" name="candidate" value={person.id} checked={person.id === chosen} onChange={() => setChosen(person.id)} />
            <Avatar name={person.name} />
            <span className="account-row-identity"><strong data-private="">{person.name}</strong><small data-private="">{person.email}</small></span>
          </Selectable>)}
          {state.data.items.length === 0 && <p className="account-muted">{text("noCandidates")}</p>}
        </div>
        <AccountPager offset={offset} nextOffset={state.data.nextOffset} onPage={value => { setOffset(value); setChosen(""); }} />
      </>}
    </>}
  </AccountDialog>;
}
