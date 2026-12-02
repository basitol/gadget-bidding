import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, RefreshControl } from 'react-native';
import { G, GlassScreen, GlassHeader, GlassCard } from '../../../components/glass';
import { fonts } from '../../../constants';
import { sellerStoreService, StaffActivity, shortDay } from '../../../services/sellerStore.service';
import { initialsOf } from '../../buyer/categories';
import { TINT } from '../onboarding/kit';
import { LoadingScreen, Overline, errText, s as shared } from './shared';

type Item = StaffActivity['items'][number];

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** "Today" / "Yesterday" / "Nov 24" (with the year when it isn't this year). */
const dayHeading = (iso: string) => {
  const d = new Date(iso);
  const now = new Date();
  if (sameDay(d, now)) return 'Today';
  if (sameDay(d, new Date(now.getTime() - 86_400_000))) return 'Yesterday';
  return shortDay(iso);
};

/** "3:15 pm" */
const timeOf = (iso: string) => {
  const d = new Date(iso);
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};

/**
 * Store › Store staff › a person (route 'StoreStaffActivity', { staffId, name }): what they changed
 * for the store lately, newest first — what, which item, when. Owner only (the server refuses staff).
 */
export const StoreStaffActivityScreen: React.FC<{
  navigation: any;
  route: { params?: { staffId?: string; name?: string } };
}> = ({ navigation, route }) => {
  const staffId = route.params?.staffId ?? '';
  const [data, setData] = useState<StaffActivity | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setFailed(null);
    try {
      setData(await sellerStoreService.staffActivity(staffId));
    } catch (e) {
      setFailed(errText(e, "Couldn't load their activity"));
    }
  }, [staffId]);

  useEffect(() => {
    load();
  }, [load]);

  const days = useMemo(() => {
    const groups: { heading: string; items: Item[] }[] = [];
    for (const item of data?.items ?? []) {
      const heading = dayHeading(item.at);
      const last = groups[groups.length - 1];
      if (last && last.heading === heading) last.items.push(item);
      else groups.push({ heading, items: [item] });
    }
    return groups;
  }, [data]);

  const title = 'Recent activity';
  if (!data) return <LoadingScreen title={title} onBack={() => navigation.goBack()} failed={failed} onRetry={load} />;

  const name = data.staff.full_name;
  const first = name.split(' ')[0] || name;

  return (
    <GlassScreen>
      <GlassHeader title={title} onBack={() => navigation.goBack()} />
      <ScrollView
        contentContainerStyle={shared.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            tintColor={G.blue}
            onRefresh={async () => {
              setRefreshing(true);
              await load();
              setRefreshing(false);
            }}
          />
        }
      >
        <View style={styles.person}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{initialsOf(name)}</Text>
          </View>
          <View style={shared.flex}>
            <Text style={styles.name} accessibilityRole="header">
              {name}
            </Text>
            <Text style={styles.meta}>
              {data.staff.joined_at
                ? `Staff · joined ${shortDay(data.staff.joined_at)}`
                : 'Staff · hasn’t signed in yet'}
            </Text>
          </View>
        </View>

        {days.length === 0 ? (
          <GlassCard style={shared.empty}>
            <Text style={shared.emptyTitle}>Nothing yet</Text>
            <Text style={shared.emptyText}>
              {data.staff.joined_at
                ? `What ${first} changes for your store shows here: listings, orders, the hub and cases.`
                : `${first} hasn’t set up their sign-in yet. What they change for your store shows here once they do.`}
            </Text>
          </GlassCard>
        ) : (
          days.map(day => (
            <View key={day.heading}>
              <Overline>{day.heading}</Overline>
              <GlassCard style={shared.group}>
                {day.items.map((item, i) => (
                  <View
                    key={item.id}
                    style={[styles.row, i < day.items.length - 1 && shared.divider]}
                    accessible
                    accessibilityLabel={`${item.what}${item.item ? `, ${item.item}` : ''}, at ${timeOf(item.at)}`}
                  >
                    <View style={shared.flex}>
                      <Text style={styles.what}>{item.what}</Text>
                      {item.item ? (
                        <Text style={styles.item} numberOfLines={2}>
                          {item.item}
                        </Text>
                      ) : null}
                    </View>
                    <Text style={styles.time}>{timeOf(item.at)}</Text>
                  </View>
                ))}
              </GlassCard>
            </View>
          ))
        )}

        <Text style={shared.help}>
          {`Changes they made for your store, newest first (up to the last ${data.limit}). Looking at things isn’t listed.`}
        </Text>
      </ScrollView>
    </GlassScreen>
  );
};

const styles = StyleSheet.create({
  person: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 8 },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: TINT.violet.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    color: TINT.violet.text,
    fontSize: 15,
    fontFamily: fonts.medium,
  },
  name: {
    color: G.ink,
    fontSize: 19,
    letterSpacing: -0.2,
    fontFamily: fonts.medium,
  },
  meta: {
    color: G.slate,
    fontSize: 13,
    lineHeight: 18,
    fontFamily: fonts.regular,
    marginTop: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  what: {
    color: G.ink,
    fontSize: 15,
    lineHeight: 20,
    fontFamily: fonts.medium,
  },
  item: {
    color: G.slate,
    fontSize: 13,
    lineHeight: 18,
    fontFamily: fonts.regular,
    marginTop: 2,
  },
  time: {
    color: G.muted,
    fontSize: 13,
    lineHeight: 20,
    fontFamily: fonts.regular,
    fontVariant: ['tabular-nums'],
  },
});
