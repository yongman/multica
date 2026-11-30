-- name: DeleteWorkspaceMobilePush :exec
-- Delete before the workspace's inbox rows, which are the ownership anchor.
DELETE FROM mobile_push_delivery q USING inbox_item i
WHERE q.inbox_id = i.id AND i.workspace_id = $1;
