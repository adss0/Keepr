-- Security hardening for shared spaces.

-- 1. Adding or replacing the photo of a shared receipt needs the same right as editing the receipt. Until now any
--    member could overwrite someone else's proof of purchase, even where members can't edit items.
create function public.can_change_receipt_photo(object_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.receipts r
    where r.space_id is not null
      and r.user_id::text = (storage.foldername(object_name))[1]
      and r.photo = storage.filename(object_name)
      and public.can_manage_space_items(r.space_id)
  );
$$;
revoke execute on function public.can_change_receipt_photo(text) from public, anon;
grant execute on function public.can_change_receipt_photo(text) to authenticated;

drop policy "Space members can add shared receipt photos" on storage.objects;
drop policy "Space members can replace shared receipt photos" on storage.objects;
create policy "People who may edit can add shared receipt photos" on storage.objects
  for insert to authenticated with check (bucket_id = 'receipt-photos' and public.can_change_receipt_photo(name));
create policy "People who may edit can replace shared receipt photos" on storage.objects
  for update to authenticated using (bucket_id = 'receipt-photos' and public.can_change_receipt_photo(name))
  with check (bucket_id = 'receipt-photos' and public.can_change_receipt_photo(name));

-- 2. Someone editing a receipt they didn't add can only name a photo made for that receipt ("<receipt id>..."), so
--    they can't point it at another of the owner's photos, which the shared-photo policy would then let them open.
create function public.keep_receipt_photo() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.photo is distinct from old.photo
    and new.photo is not null
    and (select auth.uid()) is distinct from old.user_id
    and not starts_with(new.photo, old.id::text) then
    raise exception 'That photo belongs to another receipt' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger receipts_keep_photo before update on public.receipts
  for each row execute function public.keep_receipt_photo();

-- 3. Owners and admins change only a space's name and its editing setting, the two things the app offers.
--    Deleting the account in created_by deletes the space, so nobody may put their own there.
revoke update on public.spaces from authenticated, anon;
grant update (name, members_can_edit) on public.spaces to authenticated;

-- 4. Only the owner changes roles, so only the owner can hand out invites that make people admins.
create or replace function public.create_space_invite(target uuid, invite_role text default 'member') returns text
language plpgsql security definer set search_path = '' as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  bytes bytea := extensions.gen_random_bytes(8);
  new_code text := '';
begin
  if coalesce(public.space_role(target), '') not in ('owner', 'admin') then
    raise exception 'Only owners and admins can invite people';
  end if;
  if invite_role is null or invite_role not in ('admin', 'member') then
    raise exception 'Invalid role';
  end if;
  if invite_role = 'admin' and public.space_role(target) <> 'owner' then
    raise exception 'Only the owner can invite admins';
  end if;
  for i in 0..7 loop
    new_code := new_code || substr(alphabet, (get_byte(bytes, i) % 32) + 1, 1);
  end loop;
  insert into public.space_invites (code, space_id, role, created_by) values (new_code, target, invite_role, (select auth.uid()));
  return new_code;
end;
$$;

-- 5. Removing someone cancels the space's open invites, so they can't walk back in with a code they still have.
--    Codes are shared by everyone invited, so all of them go; a new one is one tap away.
create function public.cancel_invites_on_removal() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (select auth.uid()) is distinct from old.user_id then
    delete from public.space_invites where space_id = old.space_id;
  end if;
  return null;
end;
$$;
create trigger space_members_cancel_invites after delete on public.space_members
  for each row execute function public.cancel_invites_on_removal();
