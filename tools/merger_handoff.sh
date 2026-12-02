# A small number of checked reviews can wait for the grouped writer without
# counting against review capacity. Their checkout, row and file turn stay
# reserved until the existing verdict worker settles them.
handoff_limit() {
  local root=$1 now=$2 mode count expiry extra receipts receipt_expiry receipt_extra order order_expiry order_extra
  read -r mode count expiry extra < "$root/base/.github/merger-writer-handoff" || return 1
  read -r receipts receipt_expiry receipt_extra < "$root/base/.github/merger-writer-receipts" || return 1
  read -r order order_expiry order_extra < "$root/base/.github/merger-review-order" || return 1
  [[ $mode == use && $count =~ ^[1-8]$ && -z $extra && $expiry =~ ^[1-9][0-9]{9}$ &&
     $receipts == use && $receipt_expiry =~ ^[1-9][0-9]{9}$ && -z $receipt_extra &&
     $order == use && $order_expiry =~ ^[1-9][0-9]{9}$ && -z $order_extra ]] &&
     (( now < expiry && expiry <= receipt_expiry && expiry <= order_expiry )) || return 1
  printf '%s\n' "$count"
}

begin_writer_handoff() {
  local root=$1 marker=$2 limit=$3 n fd leases="$1/writer-leases"
  mkdir -p "$leases" || return 1
  for (( n=1; n<=limit; n++ )); do
    exec {fd}>"$leases/$n" || return 1
    if flock -n "$fd"; then
      # The marker belongs to the retained worker directory. The dispatcher
      # ignores it once that worker exits and destroys it before slot reuse.
      if : > "$marker"; then return 0; fi
      exec {fd}>&-
      return 1
    fi
    exec {fd}>&-
  done
  return 1
}
