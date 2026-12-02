-- Durable acceptance requests and publisher fencing for the trusted merger.
-- Apply to an isolated database after owner review. This schema changes no
-- existing site, credit or submission tables. Grant access only to the merger role.
begin;

create schema merger_handoff;
revoke all on schema merger_handoff from public;

create domain merger_handoff.oid as text check (value ~ '^[0-9a-f]{40}$');

create table merger_handoff.publisher (
    singleton boolean primary key default true check (singleton),
    attempted_at timestamptz,
    settled_at timestamptz,
    admit_until timestamptz
);
insert into merger_handoff.publisher default values;

create table merger_handoff.review (
    id bigint generated always as identity primary key,
    pr integer not null check (pr > 0),
    head merger_handoff.oid not null,
    checked_base merger_handoff.oid not null,
    policy_tree merger_handoff.oid not null,
    blob merger_handoff.oid not null,
    path text not null check (path ~ '^(proofs|statements|reductions)/[A-Za-z0-9_.''-]+[.]lean$'),
    mode text not null check (mode in ('new', 'replace')),
    queue_row text not null check (length(queue_row) between 1 and 4096 and queue_row !~ '[\r\n]'),
    disposition text check (disposition in ('merged', 'retry')),
    unique (pr, head),
    check (split_part(queue_row, chr(9), 2) = head),
    check (mode = 'new' or path like 'proofs/%')
);
create index review_waiting on merger_handoff.review (path, pr, id) where disposition is null;

create table merger_handoff.attempt (
    singleton boolean primary key default true check (singleton),
    main_before merger_handoff.oid not null,
    main_after merger_handoff.oid not null check (main_before <> main_after),
    journal_before merger_handoff.oid,
    journal_after merger_handoff.oid not null,
    owner_before merger_handoff.oid not null,
    owner_after merger_handoff.oid not null check (owner_before <> owner_after),
    members jsonb not null
);

create table merger_handoff.credit (
    review_id bigint primary key references merger_handoff.review (id),
    merge merger_handoff.oid not null unique,
    next_attempt_at timestamptz not null default clock_timestamp(),
    claim uuid,
    acknowledged_at timestamptz
);

create function merger_handoff.offer(item jsonb, pending_limit integer)
returns text language plpgsql set search_path = merger_handoff, pg_catalog as $$
declare
    incoming review := jsonb_populate_record(null::review, item);
    existing review;
begin
    if pending_limit not between 1 and 512 or pending_limit is null then
        raise exception 'invalid pending limit';
    end if;
    perform 1 from publisher where singleton for update;
    select * into existing from review where pr = incoming.pr and head = incoming.head;
    if found then
        if existing.disposition is not null then
            return existing.disposition;
        end if;
        if (existing.checked_base, existing.policy_tree, existing.blob, existing.path, existing.mode, existing.queue_row)
               = (incoming.checked_base, incoming.policy_tree, incoming.blob, incoming.path, incoming.mode, incoming.queue_row) then
            return 'acknowledged';
        end if;
        return 'conflict';
    end if;
    if not exists (select from publisher where singleton and admit_until > clock_timestamp()) then
        return 'closed';
    end if;
    if exists (select from attempt a join lateral jsonb_to_recordset(a.members) m(id bigint) on true
        join review r on r.id = m.id where r.path = incoming.path and incoming.pr < r.pr) then
        return 'closed';
    end if;
    if ((select count(*) from review where disposition is null) >= pending_limit or
        (select count(*) from credit where acknowledged_at is null) >= 256) then
        return 'full';
    end if;
    insert into review (pr, head, checked_base, policy_tree, blob, path, mode, queue_row)
    values (incoming.pr, incoming.head, incoming.checked_base, incoming.policy_tree,
            incoming.blob, incoming.path, incoming.mode, incoming.queue_row);
    return 'acknowledged';
end;
$$;

create function merger_handoff.admission(window_end timestamptz)
returns boolean language sql set search_path = merger_handoff, pg_catalog as $$
    with changed as (
        update publisher set admit_until = case when window_end is not null
            then least(window_end, clock_timestamp() + interval '75 seconds') end where singleton
        returning singleton
    ) select exists(select from changed);
$$;

-- Absence and a failed read have different meanings. Read the exact head and
-- earlier same-file claims together before the ordinary writer can proceed.
create function merger_handoff.review_state(
    number integer, revision merger_handoff.oid, file_path text
) returns text language sql stable set search_path = merger_handoff, pg_catalog as $$
    select case
        when exists (select from review where pr = number and head = revision and disposition = 'merged') then 'merged'
        when exists (select from review where pr = number and head = revision and disposition is null) then 'pending'
        when exists (select from review where file_path = path and pr < number and disposition is null) then 'blocked'
        else 'ordinary'
    end;
$$;

-- A replacement runner restores every unresolved claim, including younger
-- same-file reviews that are not currently selectable by the publisher.
create function merger_handoff.waiting()
returns setof merger_handoff.review language sql stable set search_path = merger_handoff, pg_catalog as $$
    select * from review where disposition is null order by pr, id;
$$;

create function merger_handoff.replay()
returns setof merger_handoff.review language sql stable set search_path = merger_handoff, pg_catalog as $$
    select * from review where disposition is null or disposition = 'retry' order by pr, id;
$$;

-- The original row and its path stay in storage for cold recovery. Release
-- only after the ordinary journal has a local copy, and never during a push.
create function merger_handoff.return_to_review(items bigint[])
returns boolean language plpgsql set search_path = merger_handoff, pg_catalog as $$
begin
    perform 1 from publisher where singleton for update;
    if exists (select from attempt) then
        return false;
    end if;
    update review set disposition = 'retry' where id = any(items) and disposition is null;
    return true;
end;
$$;

create function merger_handoff.completed()
returns table (pr integer, head merger_handoff.oid, merge merger_handoff.oid, queue_row text)
language sql stable set search_path = merger_handoff, pg_catalog as $$
    select r.pr, r.head, c.merge, r.queue_row from review r join credit c on c.review_id = r.id
    order by r.id;
$$;

create function merger_handoff.pending(batch_width integer)
returns setof merger_handoff.review language sql stable set search_path = merger_handoff, pg_catalog as $$
    select * from (
        select distinct on (path) * from review where disposition is null order by path, pr, id
    ) eligible order by pr, id limit greatest(0, least(batch_width, 64));
$$;

create function merger_handoff.stage(plan jsonb)
returns boolean language plpgsql set search_path = merger_handoff, pg_catalog as $$
declare
    proposed attempt := jsonb_populate_record(null::attempt, plan);
    last_attempt timestamptz;
    member_count integer;
begin
    select greatest(attempted_at, settled_at) into last_attempt from publisher where singleton for update;
    if last_attempt + interval '90 seconds' > clock_timestamp() or exists (select from attempt) then
        return false;
    end if;
    member_count := jsonb_array_length(proposed.members);
    if member_count is null or member_count not between 1 and 64 or
       proposed.members -> -1 ->> 'merge' is distinct from proposed.main_after then
        return false;
    end if;
    if not (select count(distinct r.pr) = member_count and count(distinct r.path) = member_count
                   and count(distinct m.merge) = member_count
              from jsonb_to_recordset(proposed.members) m(id bigint, head oid, merge oid)
              join review r on r.id = m.id and r.head = m.head and r.disposition is null
             where not exists (select from review older where older.path = r.path and older.disposition is null
                                   and (older.pr, older.id) < (r.pr, r.id))) then
        return false;
    end if;
    insert into attempt (main_before, main_after, journal_before, journal_after, owner_before, owner_after, members)
    values (proposed.main_before, proposed.main_after, proposed.journal_before, proposed.journal_after,
            proposed.owner_before, proposed.owner_after, proposed.members);
    update publisher set attempted_at = clock_timestamp() where singleton;
    return true;
end;
$$;

-- Receipt observations are supplied by the credentialed publisher after reading Git.
-- A timeout or unchanged refs leave the attempt in place for reconciliation.
create function merger_handoff.confirm(
    verified_main merger_handoff.oid, verified_journal merger_handoff.oid
) returns boolean language plpgsql set search_path = merger_handoff, pg_catalog as $$
declare
    planned attempt;
begin
    perform 1 from publisher where singleton for update;
    select * into planned from attempt where singleton;
    if not found or (planned.main_after, planned.journal_after)
            is distinct from (verified_main, verified_journal) then
        return false;
    end if;
    insert into credit (review_id, merge)
        select id, merge from jsonb_to_recordset(planned.members) m(id bigint, merge oid);
    update review set disposition = 'merged'
        where id in (select id from jsonb_to_recordset(planned.members) m(id bigint));
    update publisher set settled_at = clock_timestamp() where singleton;
    delete from attempt where singleton;
    return true;
end;
$$;

-- Use after publication has stopped and a different, verified ownership ref fences the attempt.
create function merger_handoff.release_fenced(owner_tip merger_handoff.oid, journal_tip merger_handoff.oid)
returns boolean language plpgsql set search_path = merger_handoff, pg_catalog as $$
declare
    last_attempt timestamptz;
begin
    select attempted_at into last_attempt from publisher where singleton for update;
    if owner_tip is null or last_attempt is null or last_attempt + interval '90 seconds' > clock_timestamp() then
        return false;
    end if;
    delete from attempt where singleton and owner_before <> owner_tip and owner_after <> owner_tip
        and journal_before is not distinct from journal_tip;
    if not found then
        return false;
    end if;
    update publisher set settled_at = clock_timestamp() where singleton;
    return true;
end;
$$;

create index credit_waiting on merger_handoff.credit (next_attempt_at, review_id)
    where acknowledged_at is null;

create function merger_handoff.claim_credit(token uuid, batch_size integer)
returns table (id bigint, pr integer, head merger_handoff.oid, merge merger_handoff.oid)
language sql set search_path = merger_handoff, pg_catalog as $$
    with selected as (
        select c.review_id from credit c
        where c.acknowledged_at is null and c.next_attempt_at <= statement_timestamp()
        order by c.next_attempt_at, c.review_id
        limit greatest(0, least(batch_size, 32)) for update skip locked
    ), claimed as (
        update credit c set claim = token, next_attempt_at = statement_timestamp() + interval '5 minutes'
        from selected s where c.review_id = s.review_id and token is not null
        returning c.review_id, c.merge
    )
    select r.id, r.pr, r.head, c.merge from claimed c join review r on r.id = c.review_id order by r.id;
$$;

create function merger_handoff.acknowledge_credit(item_id bigint, token uuid)
returns boolean language sql set search_path = merger_handoff, pg_catalog as $$
    with settled as (
        update credit set acknowledged_at = clock_timestamp(), claim = null
        where review_id = item_id and claim = token and acknowledged_at is null
        returning review_id
    ) select exists(select from settled);
$$;

create function merger_handoff.cooled_down()
returns boolean language sql stable set search_path = merger_handoff, pg_catalog as $$
    select coalesce(greatest(attempted_at, settled_at) + interval '90 seconds' <= statement_timestamp(), true)
        and not exists (select from attempt)
    from publisher where singleton;
$$;

revoke all on all tables in schema merger_handoff from public;
revoke all on all sequences in schema merger_handoff from public;
revoke execute on all functions in schema merger_handoff from public;

commit;
