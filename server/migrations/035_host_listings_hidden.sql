UPDATE users u
SET role = 'host', updated_at = now()
WHERE u.role = 'user'
  AND u.email LIKE 'seed-%@foyaltoloman.invalid'
  AND EXISTS (SELECT 1 FROM listings l WHERE l.host_id = u.id AND l.status <> 'archived');

UPDATE listings l
SET status = 'draft', updated_at = now()
FROM users u
WHERE u.id = l.host_id
  AND u.email LIKE 'seed-%@foyaltoloman.invalid'
  AND u.role = 'host'
  AND l.status = 'published';
